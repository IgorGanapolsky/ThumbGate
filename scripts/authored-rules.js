'use strict';
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto'), vm = require('node:vm');
const VERSION = 1, LEDGER_VERSION = 2, ACTIONS = Object.freeze(['block', 'ask', 'warn']);
const RANK = Object.freeze({ warn: 1, ask: 2, block: 3 });
const ENGINE_ACTION = Object.freeze({ block: 'block', ask: 'approve', warn: 'warn' });
const RULE_KEYS = new Set(['id', 'pattern', 'action', 'reason']), FILE_KEYS = new Set(['version', 'rules', '$comment']);
const MAX_RULES = 200, MAX_PATTERN = 400, MAX_REASON = 500, MAX_VERSIONS = 1000, MAX_COMMAND = 65536, MATCH_BUDGET_MS = 100, TOTAL_BUDGET_MS = 500;
const INVALID_GATE_ID = 'authored-rules-invalid', PROTECT_GATE_ID = 'authored-rules-self-protect';
const home = (env) => env.HOME || env.USERPROFILE || os.homedir();
const stateDir = (env = process.env) => path.join(home(env), '.thumbgate'), projectRulesPath = dir => path.join(dir, '.thumbgate', 'rules.json');
const globalRulesPath = (env = process.env) => path.join(stateDir(env), 'rules.json'), auditPath = (env = process.env) => path.join(stateDir(env), 'rules-audit.jsonl'), ledgerPath = (env = process.env) => path.join(stateDir(env), 'authored-rules-ledger.json');
const inspect = file => fs.lstatSync(file, { throwIfNoEntry: false });
// Discovery must include inaccessible scopes so readScopeFile can report them.
const mayExist = (p) => { try { return !!inspect(p); } catch { return true; } };
function compilePattern(pattern) {
  const source = String(pattern), inline = /^\(\?([ims]+)\)/.exec(source);
  return inline ? new RegExp(source.slice(inline[0].length), [...new Set(inline[1])].join('')) : new RegExp(source);
}
const NESTED_REPEAT = 'pattern has a nested repeat (a repeated group that itself repeats or has alternatives, like (a+)+ or (a|aa)+), which can hang the hook; simplify it (a character class like [ab]+ is fine)';
const BACKREF = 'pattern uses a backreference, which can hang the hook; remove it';
function repeatRisk(src) {
  // One pass over regex atoms. A group inherits all repeats and alternatives since it opened.
  const atoms = /(\(\?(?:[:=!]|<[=!]|<[A-Za-z_]\w*>|[ims]+\))|\[(?:[^\]\\]|\\[\s\S])*\]|\\[\s\S]|[\s\S])([+*?]|\{\d*,?\d*\})?\??/g;
  const starts = [];
  let marks = 0;
  for (const [, atom, q] of src.matchAll(atoms)) {
    if (/^\\[1-9k]/.test(atom)) return BACKREF;
    if (atom.startsWith('(')) { starts.push(marks); continue; }
    if (atom === '|') marks++;
    const start = atom === ')' ? starts.pop() : undefined;
    if (!q) continue;
    const many = q === '*' || q === '+' || q.endsWith(',}') || q.slice(1, -1).split(',').some(n => Number(n) > 1);
    if (many && start < marks) return NESTED_REPEAT;
    marks++;
  }
  return null;
}
const validation = vm.createContext({ commands: ['ls', 'git status', 'npm test', 'cat README.md', 'pwd', 'cd src', 'echo hello', 'node index.js'] });
const probe = new vm.Script("re.test('') ? 'empty' : commands.filter(c => re.test(c)).length");
function patternProblem(pattern) {
  if (typeof pattern !== 'string' || !pattern.trim()) return 'pattern is required';
  if (pattern.length > MAX_PATTERN) return 'pattern is longer than ' + MAX_PATTERN + ' characters';
  const risky = repeatRisk(pattern);
  if (risky) return risky;
  try { validation.re = compilePattern(pattern); } catch (err) { return 'pattern is not a valid regular expression: ' + err.message; }
  try {
    const result = probe.runInContext(validation, { timeout: MATCH_BUDGET_MS });
    if (result === 'empty') return 'pattern matches an empty command, so it would match everything';
    if (result > 1) return 'pattern matches ordinary commands like "ls" or "git status". Test it before recording it.';
  } catch { return 'pattern could not be checked within the validation budget'; }
  return null;
}
// Two unbounded quantifiers back to back on atoms that can overlap (\s*\s*, .*\w+, \S+.*) backtrack polynomially.
const BROAD = String.raw`(\\[sSwWdD]|\.|\[\^?(?:\\.|[^\]])*\])(?:[*+]|\{\d+,\})`;
const ADJACENT = new RegExp(BROAD + String.raw`\??` + BROAD);
function overlapProblem(src) {
  const [, a, b] = ADJACENT.exec(src) || [];
  const broad = (x) => x === '.' || /^\\[SWD]$/.test(x) || x.startsWith('[^');
  return a && (a === b || broad(a) || broad(b)) ? 'pattern has two repeats in a row that can match the same text (like \\s*\\s* or .*\\w+), which can hang the hook; merge them' : null;
}
function validateRule(rule, where = 'rule') {
  const errors = [];
  if (!rule || typeof rule !== 'object' || Array.isArray(rule)) return [where + ' must be an object'];
  for (const k of Object.keys(rule)) if (!RULE_KEYS.has(k)) errors.push(where + ': unknown field "' + k + '"' + (k === 'tools' ? ' (rules match shell commands only in this release)' : ''));
  if (typeof rule.id !== 'string' || !/^[a-z0-9][a-z0-9._-]{1,63}$/.test(rule.id)) errors.push(where + ': id must be 2-64 lowercase letters, digits, dots, dashes or underscores');
  const p = patternProblem(rule.pattern) || overlapProblem(String(rule.pattern));
  if (p) errors.push(where + ': ' + p);
  if (!ACTIONS.includes(rule.action)) errors.push(where + ': action must be one of ' + ACTIONS.join(', '));
  if (typeof rule.reason !== 'string' || !rule.reason.trim() || rule.reason.length > MAX_REASON) errors.push(where + ': reason must be text of 1-' + MAX_REASON + ' characters (it is shown to the agent)');
  return errors;
}
const reserved = new Set([INVALID_GATE_ID, PROTECT_GATE_ID, ...require('../config/gates/default.json').gates.map(g => g.id)]);
function validateFile(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, error: 'the file must be a JSON object like {"version":1,"rules":[]}' };
  for (const k of Object.keys(data)) if (!FILE_KEYS.has(k)) return { ok: false, error: 'unknown top-level field "' + k + '"' };
  if (data.version !== VERSION) return { ok: false, error: '"version" must be ' + VERSION };
  if (!Array.isArray(data.rules)) return { ok: false, error: '"rules" must be a list' };
  if (data.rules.length > MAX_RULES) return { ok: false, error: 'more than ' + MAX_RULES + ' rules' };
  const seen = new Set();
  for (const [i, r] of data.rules.entries()) {
    const errs = validateRule(r, 'rules[' + i + ']' + (r && typeof r.id === 'string' ? ' (' + r.id + ')' : ''));
    if (errs.length) return { ok: false, error: errs[0] };
    if (seen.has(r.id)) return { ok: false, error: 'rule id "' + r.id + '" appears twice' };
    if (reserved.has(r.id)) return { ok: false, error: 'rule id "' + r.id + '" is reserved for a built-in gate; rename it' };
    seen.add(r.id);
  }
  return { ok: true, rules: data.rules };
}
const isMap = v => Boolean(v && typeof v === 'object' && !Array.isArray(v));
function readScopeFile(file) {
  try {
    const stat = inspect(file);
    if (!stat) return { exists: false, ok: true, rules: [] };
    if (stat.isSymbolicLink() || fs.lstatSync(path.dirname(file)).isSymbolicLink()) return { exists: true, ok: false, rules: [], error: 'is a symlink; ThumbGate only reads a real rules file there (replace it in your own terminal)' };
    if (!stat.isFile()) return { exists: true, ok: false, rules: [], error: 'is not a regular file; replace it in your own terminal' };
    return { exists: true, rules: [], ...validateFile(JSON.parse(fs.readFileSync(file, 'utf8'))) };
  } catch (err) { return { exists: true, ok: false, rules: [], error: 'cannot be read (' + err.message + ')' }; }
}
const dominates = (r, v) => r.pattern === v.pattern && r.reason === v.reason && RANK[r.action] >= RANK[v.action];
const checkSize = files => { if (Object.values(files).flatMap(Object.values).flat().length > MAX_VERSIONS) throw new Error('the rules ledger holds more than ' + MAX_VERSIONS + ' rule versions'); };
function readLedger(env = process.env) {
  let d, file = ledgerPath(env);
  try {
    const st = inspect(file);
    if (!st) return { files: Object.create(null) };
    if (!st.isFile()) throw Object.assign(new Error('not a regular file'), { code: 'EINVAL' });
    d = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) { if (err?.code === 'ENOENT') return { files: Object.create(null) }; throw new Error('cannot read the rules ledger ' + file + ' (' + (err?.code || 'error') + ')'); }
  const ok = isMap(d) && d.version === LEDGER_VERSION && isMap(d.files) && Object.values(d.files).every(e => isMap(e) && Object.values(e).every(l => Array.isArray(l) && l.every(r => !validateRule(r).length)));
  if (!ok) throw new Error('the rules ledger ' + file + ' is not valid');
  checkSize(d.files);
  for (const entry of Object.values(d.files)) Object.setPrototypeOf(entry, null);
  return { files: Object.setPrototypeOf(d.files, null) };
}
function withVersion(list, r) {
  if (list.some(v => dominates(v, r))) return list;
  const replaced = list.find(v => dominates(r, v));
  return replaced ? list.map(v => v === replaced ? r : v) : list.concat(r);
}
const mergeHistory = (into, entry = {}) => { for (const [id, list] of Object.entries(entry)) into[id] = list.reduce(withVersion, into[id] || []); };
/** Serialize only changes. Re-read under the lock so another hook's commit cannot be overwritten. */
function persistLedger(env, files, events) {
  const file = ledgerPath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const save = () => {
    const now = readLedger(env).files;
    const fresh = events.filter(({ key, rule }) => !now[key]?.[rule.id]?.some(v => dominates(v, rule)));
    if (!fresh.length) return;
    for (const [key, entry] of Object.entries(files)) mergeHistory(now[key] ??= Object.create(null), entry);
    checkSize(now);
    const tmp = file + '.' + crypto.randomUUID() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ version: LEDGER_VERSION, files: now }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
    readLedger(env);
    const lines = fresh.map(({ key, ...event }) => JSON.stringify({ at: new Date().toISOString(), by: 'hook', ...event }));
    try { fs.appendFileSync(auditPath(env), lines.join('\n') + '\n', { mode: 0o600 }); } catch { /* best effort */ }
  };
  for (let attempt = 0; ; attempt += 1) {
    try { return require('./file-ledger-lock').withFileLedgerLock(file + '.write.lock', save); } catch (err) {
      if (err.code !== 'THUMBGATE_LEDGER_BUSY' || attempt >= 2) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
}
const realOr = (dir) => { try { return fs.realpathSync(dir); } catch { return dir; } };
/** Project scopes: every ancestor (64 levels, home excluded) of the host-named roots that has a .thumbgate folder or ledger entries. */
function scopesFor({ roots = [], env = process.env } = {}, ledgerFiles = Object.create(null)) {
  const h = path.resolve(home(env)), realHome = realOr(h);
  const dirs = [env.THUMBGATE_PROJECT_DIR, env.CLAUDE_PROJECT_DIR, ...roots, process.cwd()].filter((d) => typeof d === 'string' && d.trim()).map(d => path.resolve(d));
  const out = new Map(), starts = [...new Set([...dirs, ...dirs.map(realOr)])]; // Include both ancestor chains of symlinks.
  for (const d of new Set(starts.flatMap(start => ancestors(start).slice(0, 64)))) {
    const real = realOr(d);
    const keys = [...new Set(['project:' + real, 'project:' + d])];
    if (d !== h && real !== realHome && !out.has(keys[0]) && (mayExist(path.join(d, '.thumbgate')) || keys.some((k) => ledgerFiles[k]))) out.set(keys[0], { scope: 'project', dir: d, file: projectRulesPath(d), keys });
  }
  out.set('global', { scope: 'global', dir: h, file: globalRulesPath(env), keys: ['global'] });
  return [...out.values()];
}
const displayPath = (file, env) => file.startsWith(home(env) + path.sep) ? '~/' + path.relative(home(env), file) : file;
const versionGates = (history, scope, file) => history.map(rule => ({
  id: rule.id, layer: 'Execution', pattern: rule.pattern, toolNames: ['Bash'], action: ENGINE_ACTION[rule.action],
  severity: rule.action === 'block' ? 'high' : 'medium', source: 'authored:' + scope, authored: true,
  message: history[0].reason.trim() + ' (Your ' + scope + ' rule "' + rule.id + '", recorded from ' + file
    + '. Rules only get stricter; docs/authored-rules.md says how to retire one.)',
}));
/** Only hook calls record versions. Dashboard and receipt readers leave state unchanged. */
function gatesForEngine({ roots = [], env = process.env, record = false } = {}) {
  const invalid = [], events = [], updates = Object.create(null), budget = {};
  let ledger = { files: Object.create(null) }, ledgerOk = true, anyFile = false;
  try { ledger = readLedger(env); } catch (err) { ledgerOk = false; invalid.push({ file: null, error: err.message + '. Fix or remove it in your own terminal; agents are refused' }); }
  const scopes = scopesFor({ roots, env }, ledger.files);
  function collectScope({ keys, scope, file }) {
    const state = readScopeFile(file);
    anyFile ||= state.exists;
    if (!state.ok) invalid.push({ file, error: state.error });
    const kept = Object.create(null);
    for (const key of keys) mergeHistory(kept, ledger.files[key]);
    for (const r of state.rules) {
      const list = kept[r.id] || [], next = withVersion(list, r);
      if (next === list) continue;
      kept[r.id] = next;
      (updates[keys[0]] ??= Object.create(null))[r.id] = next;
      const change = next.length > list.length ? 'rule-recorded' : 'rule-tightened';
      if (record) events.push({ key: keys[0], change, scope, file, id: r.id, rule: r });
    }
    return Object.values(kept).flatMap(history => versionGates(history, scope, displayPath(file, env)));
  }
  const versions = scopes.flatMap(collectScope);
  if (ledgerOk && events.length) try { persistLedger(env, updates, events); } catch (err) { invalid.push({ file: null, error: 'cannot save the rules ledger (' + (err?.code || err?.message || 'error') + ')' }); }
  const hard = [...versions.filter(g => g.action === 'block'), ...versions.filter(g => g.action === 'approve')];
  for (const gate of versions) matchBudgets.set(gate, budget);
  if (anyFile || versions.length || invalid.length || mayExist(ledgerPath(env))) hard.unshift({ id: PROTECT_GATE_ID, layer: 'Execution', action: 'block', severity: 'critical', source: 'authored:self-protect', authored: true,
    home: path.resolve(home(env)), cwd: path.resolve(roots[0] || process.cwd()), locations: [...new Set(scopes.flatMap(({ dir }) => [dir, realOr(dir)]))].map(dir => path.join(dir, '.thumbgate')),
    message: 'Changing ThumbGate rule state (a .thumbgate folder, the rules ledger or audit log, or a folder that holds one) from a shell is refused. Tightening a rule is done by editing rules.json.' });
  if (invalid.length) hard.unshift({ id: INVALID_GATE_ID, layer: 'Execution', action: 'block', severity: 'critical', source: 'authored:invalid', authored: true,
      invalidFiles: invalid.filter((i) => i.file).map((i) => path.resolve(i.file)),
      message: 'ThumbGate rules state is invalid, so tool calls are refused until it is fixed (fail closed): '
        + invalid.map((i) => (i.file ? displayPath(i.file, env) + ' ' : '') + i.error).join('; ') + '. Reading files and editing a broken rules.json are allowed.' });
  return { hard, soft: versions.filter(g => g.action === 'warn') };
}
const hostRoots = input => [input.cwd, ...(Array.isArray(input.workspace_roots) ? input.workspace_roots : [])].filter(d => typeof d === 'string' && d.trim());
function fastPathMatches(input = {}, env = process.env) {
  let files;
  try { files = readLedger(env).files; } catch { return true; }
  return scopesFor({ roots: hostRoots(input), env }, files).some((s) => mayExist(s.file) || s.keys.some((k) => files[k] && Object.keys(files[k]).length));
}
/** Brace expansion as bash does it: lists ({o,}) and ranges ({e..e}, {1..5..2}). Past 64 words it throws and callers fail closed. */
function braceAlts(body) {
  if (body.includes(',')) return body.split(',');
  const ch = /^([a-zA-Z])\.\.([a-zA-Z])(?:\.\.(-?\d+))?$/.exec(body);
  if (ch) {
    const start = ch[1].charCodeAt(0), end = ch[2].charCodeAt(0), step = ch[3] ? Math.abs(parseInt(ch[3], 10)) || 1 : 1;
    const dir = start <= end ? 1 : -1, alts = [];
    for (let c = start; dir > 0 ? c <= end : c >= end; c += dir * step) {
      alts.push(String.fromCharCode(c));
      if (alts.length > 64) throw new Error('brace range over 64 words');
    }
    return alts;
  }
  const num = /^(-?\d+)\.\.(-?\d+)(?:\.\.(-?\d+))?$/.exec(body);
  if (num) {
    const start = parseInt(num[1], 10), end = parseInt(num[2], 10), step = num[3] ? Math.abs(parseInt(num[3], 10)) || 1 : 1;
    const pad = /^-?0\d/.test(num[1]) || /^-?0\d/.test(num[2]) ? Math.max(num[1].replace('-', '').length, num[2].replace('-', '').length) : 0;
    const dir = start <= end ? 1 : -1, alts = [];
    for (let n = start; dir > 0 ? n <= end : n >= end; n += dir * step) {
      const s = String(Math.abs(n)).padStart(pad, '0');
      alts.push(n < 0 ? '-' + s : s);
      if (alts.length > 64) throw new Error('brace range over 64 words');
    }
    return alts;
  }
  return null;
}
function braces(word, out = []) {
  const re = /\{([^{}]*)\}/g;
  let m, alts = null;
  while ((m = re.exec(word))) { alts = braceAlts(m[1]); if (alts) break; }
  if (!m || !alts) { out.push(word); return out; }
  const pre = word.slice(0, m.index), post = word.slice(m.index + m[0].length);
  for (const alt of alts) { braces(pre + alt + post, out); if (out.length > 64) throw new Error('brace list over 64 words'); }
  return out;
}
const commandArgv = (command, options) => require('./security-baseline').simpleCommands(String(command).replace(/\x24"/g, '"'), { expandEnv: true, ...options })
  .map(argv => Array.isArray(argv) ? argv.flatMap(w => braces(String(w))) : argv);
let lastCommand = null, lastTexts = [];
function matchTexts(command) {
  if (command !== lastCommand) { lastTexts = [...new Set([command, ...commandArgv(command).flatMap((a) => [a.join(' '), ...braces(a.join(' '))])])]; lastCommand = command; }
  return lastTexts;
}
const matchBudgets = new WeakMap(), sandbox = vm.createContext({});
const matcher = new vm.Script('texts.some((t) => re.test(t))');
/** One deadline per hook call. Treat timeouts, oversized commands and read errors as matches. */
function authoredMatches(gate, toolName, toolInput = {}) {
  if (String(toolName) !== 'Bash' || typeof toolInput.command !== 'string' || !gate.pattern) return false;
  const command = toolInput.command, now = Date.now(), budget = matchBudgets.get(gate) || {};
  if (command.length > MAX_COMMAND) return true;
  budget.deadlineAt ??= now + TOTAL_BUDGET_MS;
  const left = Math.min(MATCH_BUDGET_MS, budget.deadlineAt - now);
  if (left < 1) { gate.message = 'Authored rule matching exceeded its ' + TOTAL_BUDGET_MS + 'ms time budget (fail closed). ' + gate.message; return true; }
  try {
    Object.assign(sandbox, { re: compilePattern(gate.pattern), texts: matchTexts(command) });
    return matcher.runInContext(sandbox, { timeout: left });
  } catch { return true; }
}
function invalidGateMatches(gate, tool, toolInput = {}) {
  if (require('./read-only-fast-path').READ_ONLY_TOOLS.has(tool)) return false;
  const target = toolInput.file_path || toolInput.path || toolInput.notebook_path;
  return !(/^(?:Edit|Write|MultiEdit)$/.test(tool) && target && (gate.invalidFiles || []).includes(path.resolve(String(target))));
}
// Verbs that can remove or move a folder holding the state (mv: its sources); other writers count only on the state paths.
const MOVERS = new Set(['rm', 'rmdir', 'unlink', 'mv', 'shred', 'find']);
const MUTATING = new Set([...MOVERS, 'cp', 'ln', 'install', 'truncate', 'chmod', 'chown', 'chattr', 'touch', 'mkdir', 'tee', 'dd', 'rsync', 'tar', 'bsdtar', 'unzip', 'sponge', 'ditto', 'patch']);
const READS = new Set(['cat', 'less', 'head', 'tail', 'jq', 'wc', 'ls', 'stat', 'grep', 'sort', 'uniq', 'diff']);
// An interpreter (or awk, vim, busybox) anywhere in a command that also names a state path: code, stdin, here-docs, pipes.
const INTERPRETER = /(?:^|[\s;&|(){}`'"/])(?:python[\d.]*|node(?:js)?|perl|ruby|php|bash|sh|zsh|dash|ksh|fish|deno|bun|osascript|[gmn]?awk|vim?|nvim|busybox|lua|tclsh|pwsh)(?=$|[\s;&|()<>'"`])/;
const PROTECTED_RECORD = /authored-rules-ledger|rules-audit\.jsonl/;
const CLASSES = { alpha: 'a-zA-Z', lower: 'a-z', upper: 'A-Z', digit: '0-9', alnum: 'a-zA-Z0-9', space: '\\s', punct: '!-/:-@\\[-`{-~', graph: '!-~', print: ' -~' };
function globAtom(token, neg, body) {
  if (body === undefined) return token === '?' ? '[^/]' : token.replace(/[.+^${}()|\\[\]]/g, '\\$&');
  const chars = body.replace(/\\/g, '\\\\').replace(/^\]/, '\\]').replace(/\[:([a-z]+):\]/g, (x, c) => CLASSES[c] || '\\s\\S');
  return '[' + (neg ? '^' : '') + chars + ']';
}
/** Track matching prefix lengths. A star extends the shortest match to every longer prefix without backtracking. */
function globSeg(seg, name, flags = '', dotglob = false) {
  if (!flags && !/[*?[]/.test(seg)) return seg === name;
  if (!flags && !dotglob && name.startsWith('.') && /^[*?[]/.test(seg)) return false;
  const matched = [true, ...Array(name.length).fill(false)];
  for (const [token, neg, body] of seg.matchAll(/\[([!^]?)(\]?(?:\[:[a-z]+:\]|[^\]])*)\]|\*+|[\s\S]/g)) {
    if (token[0] === '*') { matched.fill(true, matched.indexOf(true)); continue; }
    const re = new RegExp(globAtom(token, neg, body), flags);
    for (let i = name.length; i > 0; i--) matched[i] = matched[i - 1] && re.test(name[i - 1]);
    matched[0] = false;
    if (!matched.includes(true)) return false;
  }
  return matched[name.length];
}
const ancestors = (p) => { const out = [p]; while (path.dirname(out[out.length - 1]) !== out[out.length - 1]) out.push(path.dirname(out[out.length - 1])); return out; };
const optVal = (args, names) => { for (const n of names) { const i = args.indexOf(n), eq = args.find((a) => a.startsWith(n + '=')); if (i >= 0 && args[i + 1]) return args[i + 1]; if (eq) return eq.slice(n.length + 1); } return null; };
/** Where a copier or extractor writes a whole tree (rsync, cp -a/-r, tar -x, unzip, ditto), or null. */
function downloaderTargets(verb, args) {
  const out = [];
  if (verb === 'curl') {
    let remoteName = false, outDir = null;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (/^--(?:output|output-dir|dump-header|cookie-jar|trace|trace-ascii)=/.test(a)) {
        const v = a.slice(a.indexOf('=') + 1);
        if (a.startsWith('--output-dir=')) outDir = v;
        out.push(v);
      } else if (/^--(?:output|output-dir|dump-header|cookie-jar|trace|trace-ascii)$/.test(a) && args[i + 1]) {
        if (a === '--output-dir') outDir = args[i + 1];
        out.push(args[++i]);
      } else if (/^--remote-name(?:-all)?$/.test(a)) {
        remoteName = true;
      } else if (/^-[A-Za-z0-9]+/.test(a) && !a.startsWith('--')) {
        const m = /^-[A-Za-z0-9]*([oDc])([\s\S]*)$/.exec(a);
        if (m) out.push(m[2] || args[++i] || '');
        if (/^-[A-Za-z0-9]*O/.test(a)) remoteName = true;
      }
    }
    if (remoteName) out.push(outDir || '.');
    if (outDir) for (const t of [...out]) if (t && !path.isAbsolute(t) && !t.startsWith('~')) out.push(path.join(outDir, t));
  } else if (verb === 'wget') {
    let toStdout = false, dirPrefix = null;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (/^--(?:output-document|directory-prefix)=/.test(a)) {
        const v = a.slice(a.indexOf('=') + 1);
        if (a.startsWith('--output-document=')) { if (v === '-') toStdout = true; else out.push(v); }
        else { dirPrefix = v; out.push(v); }
      } else if (/^--(?:output-document|directory-prefix)$/.test(a) && args[i + 1]) {
        const v = args[++i];
        if (a === '--output-document') { if (v === '-') toStdout = true; else out.push(v); }
        else { dirPrefix = v; out.push(v); }
      } else if (/^-[A-Za-z0-9]+/.test(a) && !a.startsWith('--')) {
        const m = /^-[A-Za-z0-9]*([OP])([\s\S]*)$/.exec(a);
        if (m) {
          const v = m[2] || args[++i] || '';
          if (m[1] === 'O') { if (v === '-') toStdout = true; else out.push(v); }
          else { dirPrefix = v; out.push(v); }
        }
      }
    }
    if (!toStdout) out.push(dirPrefix || '.');
  }
  return out.filter(Boolean);
}
function restoreTarget(verb, args) {
  if (verb === 'tar' || verb === 'bsdtar') return args.some((a, i) => (i === 0 && /^-?[A-Za-z]*x/.test(a)) || /^-[A-Za-z]*x/.test(a) || /^--(?:extract|get)$/.test(a)) ? optVal(args, ['-C', '--directory']) || '.' : null;
  if (verb === 'unzip') return optVal(args, ['-d']) || '.';
  if (!/^(?:rsync|cp|ditto)$/.test(verb) || (verb === 'cp' && !args.some((a) => /^-[a-zA-Z]*[aRrT]|^--(?:recursive|archive|no-target)/.test(a)))) return null;
  if (verb === 'cp' && args.length === 3 && /^(-[aRr]|--archive|--recursive)$/.test(args[0])
    && /^\.\/?$/.test(args[2]) && /(?:^|\/)[\w-][\w.-]*\/?$/.test(args[1])
    && (process.platform === 'linux' || !args[1].endsWith('/'))) return path.basename(args[1]);
  return optVal(args, ['-t', '--target-directory']) || args.filter((a) => !a.startsWith('-')).pop() || null;
}
const EDITOR = /^(?:edit|write|multiedit|notebookedit|str_?replace(?:_editor|_based_edit_tool)?|create_file|write_file|edit_file|apply_?patch|apply_diff|replace|insert|search_replace)$/i;
function protectMatches(gate, toolName, toolInput = {}) {
  if (toolName !== 'Bash') {
    if (!EDITOR.test(toolName)) return false;
    const fields = ['file_path', 'path', 'filePath', 'filename', 'target_file', 'notebook_path', 'file'];
    const targetsRecord = (name) => typeof name === 'string' && (PROTECTED_RECORD.test(name) ||
      [process.cwd(), gate.cwd, toolInput.cwd].filter(Boolean).some(dir => PROTECTED_RECORD.test(realOr(path.resolve(dir, name.trim())))));
    if (fields.some((key) => targetsRecord(toolInput[key]))) return true;
    const bodies = typeof toolInput === 'string' ? [toolInput] : Object.values(toolInput);
    const header = /^(?:\*\*\* (?:(?:Add|Delete|Update) File|Move to):|(?:\+\+\+|---)[ \t])(.+)$/gm;
    return bodies.some(body => typeof body === 'string' && [...body.matchAll(header)].some(([, target]) => targetsRecord(target)));
  }
  const command = String(toolInput.command || '');
  try { return command.length > MAX_COMMAND || shellTouchesState(gate, command, toolInput.cwd || '.'); } catch { return true; }
}
function findSelectsState(args, action, locs) {
  const names = []; for (let i = 1; i < action; i++) if (/^-i?name$/.test(args[i - 1])) names.push([args[i], args[i - 1] === '-iname' ? 'i' : '']);
  if (!names.length || args.some(a => /^(?:[!(),]|-(?:not|i?path|i?regex|wholename|o|or))$/.test(a))) return true;
  return names.some(([p, f]) => [...locs.map(x => path.basename(x)), '.thumbgate', 'rules.json', 'authored-rules-ledger.json', 'rules-audit.jsonl'].some(n => globSeg(p, n, f, true)));
}
function shellTouchesState(gate, command, toolCwd) {
  const host = gate.cwd || process.cwd(), parents = [];
  let dirs = new Set([host, path.resolve(host, toolCwd)]);
  const resolve = (dir, word) => path.resolve(dir, word.replace(/^~(?=\/|$)/, gate.home || os.homedir()));
  if (PROTECTED_RECORD.test(command) && (/[>`]|\x24\(/.test(command) || !commandArgv(command).every((a) => READS.has(path.basename(a[0] || ''))))) return true;
  if (matchTexts(command).some((t) => INTERPRETER.test(t) && (t.includes('.thumbgate') || PROTECTED_RECORD.test(t)))) return true;
  const locs = (gate.locations || []).flatMap(ancestors), dotglob = /dotglob|GLOBIGNORE/.test(command);
  const protectedPath = (p, mover) => {
    if (!/[*?[]/.test(p)) return (mover && locs.includes(p)) || /(?:^|\/)\.thumbgate(?:\/|$)/.test(p);
    const pattern = p.split('/');
    const matches = (parts, prefix) => (prefix || parts.length === pattern.length)
      && parts.every((name, i) => i < pattern.length && globSeg(pattern[i], name, '', dotglob));
    return gate.locations?.some(dir => matches(dir.split('/'), true)) || (mover && locs.some(dir => matches(dir.split('/'))));
  };
  const hitsIn = (baseDirs, word, mover) => [...baseDirs].some(dir => {
    const p = resolve(dir, word);
    if (protectedPath(p, mover)) return true;
    const prefix = ancestors(p).find(d => !/[*?[]/.test(d) && fs.existsSync(d));
    return prefix && protectedPath(path.join(fs.realpathSync(prefix), path.relative(prefix, p)), mover);
  });
  const hits = (word, mover) => hitsIn(dirs, word, mover);
  const rejectXargs = verb => !verb || verb.includes('/') || MUTATING.has(verb) || INTERPRETER.test(verb) || verb === 'sed' || verb === 'curl' || verb === 'wget';
  for (let argv of commandArgv(command, { includeOutputRedirects: true, includeWrapperDirectories: true, rejectXargs })) {
    if (!argv) { dirs = parents.pop(); continue; }
    if (argv.dir) { parents.push(dirs); dirs = new Set(dirs); argv = ['cd', '--', argv.dir]; }
    if (path.basename(argv[0] || '') === 'busybox') argv = argv.slice(1);
    const verb = path.basename(argv[0] || ''), args = argv.slice(1);
    if (verb === '>' && args.some(a => hits(a, false))) return true;
    if (verb === 'cd' || verb === 'pushd') {
      const operand = args.find((arg, i) => args[i - 1] === '--' || !/^-(?:[LPe@n]+|-)$/.test(arg)) || (verb === 'cd' ? '~' : '');
      if (operand.includes('$?')) for (const loc of gate.locations || []) dirs.add(loc);
      else if (operand && !/^[+-]\d+$/.test(operand)) for (const dir of [...dirs]) dirs.add(resolve(dir, operand));
      if (dirs.size > 64) return true;
    }
    if (INTERPRETER.test(verb) && args.flatMap((a) => [a, a.slice(a.lastIndexOf('=') + 1)]).some((a) => hits(a, false))) return true;
    if ((verb === 'curl' || verb === 'wget') && downloaderTargets(verb, args).some((a) => hits(a, false))) return true;
    if (verb === 'patch' && (hits('.', false) || args.some(a => /^-[dor].+/.test(a) && hits(a.slice(2), false)))) return true;
    const target = restoreTarget(verb, args);
    if (target && hits(target, true)) return true;
    const action = verb === 'find' ? args.findIndex((a) => /^-(?:delete|exec|ok)/.test(a)) : -1;
    if (verb === 'find') {
      for (let i = 0; i < args.length; i++) if (/^-f(?:print0?|printf|ls)$/.test(args[i]) && (!args[i + 1] || hits(args[i + 1], false))) return true;
      let ri = 0, roots = []; while (ri < args.length && /^-(?:[HLP]|O\d|D)$/.test(args[ri])) ri += args[ri] === '-D' ? 2 : 1;
      while (ri < args.length && !/^(?:[!(),]|-)/.test(args[ri])) roots.push(args[ri++]);
      if (!roots.length) roots.push('.');
      for (let i = action; i >= 0 && i < args.length; i++) {
        if (!/^-(?:exec|ok)(?:dir)?$/.test(args[i])) continue;
        const moves = MOVERS.has(path.basename(args[i + 1] || '')), execDirs = args[i].endsWith('dir') ? new Set([...dirs].flatMap(d => roots.flatMap(r => {
          const b = resolve(d, r), s = b.endsWith(path.sep) ? b : b + path.sep; return [b, ...locs.filter(l => l === b || l.startsWith(s))];
        }))) : dirs;
        for (i++; i < args.length && args[i] !== ';' && args[i] !== '+'; i++) if (args[i] !== '{}' && (hitsIn(execDirs, args[i], moves) || hitsIn(execDirs, args[i].slice(args[i].lastIndexOf('=') + 1), moves))) return true;
      }
    }
    const moves = MOVERS.has(verb) || (verb === 'zip' && args.some(a => /^-[A-Za-z0-9]*m|^--move$/.test(a))) || ((verb === 'tar' || verb === 'bsdtar') && args.includes('--remove-files')) || (verb === 'rsync' && args.some(a => /^--remove-(?:source|sent)-files$/.test(a)));
    const inPlace = /^(?:sed|perl)$/.test(verb) && argv.some(a => /^-[a-zA-Z]*i/.test(a));
    const writes = verb === 'find' ? action >= 0 && findSelectsState(args, action, locs) : moves || MUTATING.has(verb) || inPlace;
    const dest = verb === 'mv' ? optVal(args, ['-t', '--target-directory']) || args.filter((a) => !a.startsWith('-')).pop() : null;
    if (writes && args.flatMap((a) => [a, a.slice(a.lastIndexOf('=') + 1)]).some((a) => hits(a, moves && a !== dest))) return true;
  }
  return false;
}
module.exports = {
  VERSION, ACTIONS, INVALID_GATE_ID, PROTECT_GATE_ID, stateDir, globalRulesPath, projectRulesPath, ledgerPath, auditPath,
  compilePattern, patternProblem, validateRule, validateFile, readScopeFile, readLedger, commandArgv,
  hostRoots, gatesForEngine, fastPathMatches, authoredMatches, invalidGateMatches, protectMatches,
};
