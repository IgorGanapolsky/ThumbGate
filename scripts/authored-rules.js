'use strict';
// Rules you write first: docs/designs/2026-12-16-authored-rules-core.md. Part 1 is tighten-only and shell-only: nothing
// in this module loosens, removes or disables a rule, and a weaker or removed rule keeps every version the hook recorded.
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto'), vm = require('node:vm');
const VERSION = 1, LEDGER_VERSION = 2, ACTIONS = Object.freeze(['block', 'ask', 'warn']);
const RANK = Object.freeze({ warn: 1, ask: 2, block: 3 });
const ENGINE_ACTION = Object.freeze({ block: 'block', ask: 'approve', warn: 'warn' });
const RULE_KEYS = new Set(['id', 'pattern', 'action', 'reason']);
const FILE_KEYS = new Set(['version', 'rules', '$comment']);
const ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const MAX_RULES = 200, MAX_PATTERN = 400, MAX_REASON = 500, MAX_VERSIONS = 1000, MAX_COMMAND = 65536, MATCH_BUDGET_MS = 100, TOTAL_BUDGET_MS = 500;
const INVALID_GATE_ID = 'authored-rules-invalid', PROTECT_GATE_ID = 'authored-rules-self-protect';
const home = (env) => env.HOME || env.USERPROFILE || os.homedir();
const stateDir = (env = process.env) => path.join(home(env), '.thumbgate');
const globalRulesPath = (env = process.env) => path.join(stateDir(env), 'rules.json');
const projectRulesPath = (dir) => path.join(dir, '.thumbgate', 'rules.json');
const auditPath = (env = process.env) => path.join(stateDir(env), 'rules-audit.jsonl');
const ledgerPath = (env = process.env) => path.join(stateDir(env), 'authored-rules-ledger.json');
function inspect(p) {
  try { return fs.lstatSync(p); } catch (err) { if (err.code !== 'ENOENT') throw err; }
}
// Discovery must include inaccessible scopes so readScopeFile can report them.
const mayExist = (p) => { try { return !!inspect(p); } catch { return true; } };
/** Compile like gates-engine compileGatePattern: an optional leading (?i) / (?ims) sets flags. */
function compilePattern(pattern) {
  const source = String(pattern);
  const inline = /^\(\?([ims]+)\)/.exec(source);
  if (!inline) return new RegExp(source);
  return new RegExp(source.slice(inline[0].length), [...new Set(inline[1])].join(''));
}
const NESTED_REPEAT = 'pattern has a nested repeat (a repeated group that itself repeats or has alternatives, like (a+)+ or (a|aa)+), which can hang the hook; simplify it (a character class like [ab]+ is fine)';
const BACKREF = 'pattern uses a backreference, which can hang the hook; remove it';
function repeatRisk(src) {
  const QUANT = /^(?:[+*?]|\{\d*,?\d*\})/;
  const repeatsMany = (q) => {
    if (q === '+' || q === '*') return true;
    const m = /^\{(\d*)(,?)(\d*)\}$/.exec(q);
    if (!m) return false;
    if (m[2] && !m[3]) return true;
    return Math.max(Number(m[1] || 0), Number(m[3] || 0)) > 1;
  };
  const stack = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '(') {
      stack.push({ q: false, alt: false });
      i += 1;
      if (src[i] === '?') { const m = /^\?(?:[:=!]|<[=!]|<[A-Za-z_]\w*>|[ims]+\))/.exec(src.slice(i)); i += m ? m[0].length : 1; }
      continue;
    }
    if (ch === '|') { if (stack.length) stack[stack.length - 1].alt = true; i += 1; continue; }
    let group = null;
    if (ch === ')') { group = stack.pop() || { q: false, alt: false }; i += 1; }
    else if (ch === '\\') { if (/[1-9k]/.test(src[i + 1] || '')) return BACKREF; i += 2; }
    else if (ch === '[') { i += 1; if (src[i] === '^') i += 1; if (src[i] === ']') i += 1; while (i < src.length && src[i] !== ']') i += src[i] === '\\' ? 2 : 1; i += 1; }
    else i += 1;
    const qm = QUANT.exec(src.slice(i));
    if (qm) {
      i += qm[0].length;
      if (src[i] === '?') i += 1;
      if (group && repeatsMany(qm[0]) && (group.q || group.alt)) return NESTED_REPEAT;
      if (stack.length) stack[stack.length - 1].q = true;
    }
    if (group && stack.length) { const top = stack[stack.length - 1]; top.q = top.q || group.q; top.alt = top.alt || group.alt; }
  }
  return null;
}
const BENIGN_PROBES = ['ls', 'git status', 'npm test', 'cat README.md', 'pwd', 'cd src', 'echo hello', 'node index.js'];
const validation = vm.createContext({ commands: BENIGN_PROBES });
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
const BROAD = String.raw`(?:\\[sSwWdD]|\.|\[\^?(?:\\.|[^\]])*\])`;
const ADJACENT = new RegExp(BROAD + String.raw`(?:[*+]|\{\d+,\})\??` + BROAD + String.raw`(?:[*+]|\{\d+,\})`);
function overlapProblem(src) {
  const m = ADJACENT.exec(src);
  if (!m) return null;
  const [a, b] = [/^(\\[sSwWdD]|\.|\[\^?(?:\\.|[^\]])*\])/.exec(m[0])[1], /(\\[sSwWdD]|\.|\[\^?(?:\\.|[^\]])*\])(?:[*+]|\{\d+,\})$/.exec(m[0])[1]];
  const broad = (x) => x === '.' || /^\\[SWD]$/.test(x) || x.startsWith('[^');
  return a === b || broad(a) || broad(b) ? 'pattern has two repeats in a row that can match the same text (like \\s*\\s* or .*\\w+), which can hang the hook; merge them' : null;
}
function validateRule(rule, where = 'rule') {
  const errors = [];
  if (!rule || typeof rule !== 'object' || Array.isArray(rule)) return [where + ' must be an object'];
  for (const k of Object.keys(rule)) if (!RULE_KEYS.has(k)) errors.push(where + ': unknown field "' + k + '"' + (k === 'tools' ? ' (rules match shell commands only in this release)' : ''));
  if (typeof rule.id !== 'string' || !ID_RE.test(rule.id)) errors.push(where + ': id must be 2-64 lowercase letters, digits, dots, dashes or underscores');
  const p = patternProblem(rule.pattern) || overlapProblem(String(rule.pattern));
  if (p) errors.push(where + ': ' + p);
  if (!ACTIONS.includes(rule.action)) errors.push(where + ': action must be one of ' + ACTIONS.join(', '));
  if (typeof rule.reason !== 'string' || !rule.reason.trim() || rule.reason.length > MAX_REASON) errors.push(where + ': reason must be text of 1-' + MAX_REASON + ' characters (it is shown to the agent)');
  return errors;
}
function reservedIds() {
  const data = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'gates', 'default.json'), 'utf8'));
  return new Set([INVALID_GATE_ID, PROTECT_GATE_ID, ...(data.gates || []).filter((g) => g && g.id).map((g) => g.id)]);
}
function validateFile(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, error: 'the file must be a JSON object like {"version":1,"rules":[]}' };
  for (const k of Object.keys(data)) if (!FILE_KEYS.has(k)) return { ok: false, error: 'unknown top-level field "' + k + '"' };
  if (data.version !== VERSION) return { ok: false, error: '"version" must be ' + VERSION };
  if (!Array.isArray(data.rules)) return { ok: false, error: '"rules" must be a list' };
  if (data.rules.length > MAX_RULES) return { ok: false, error: 'more than ' + MAX_RULES + ' rules' };
  const seen = new Set();
  const reserved = reservedIds();
  for (let i = 0; i < data.rules.length; i += 1) {
    const r = data.rules[i];
    const errs = validateRule(r, 'rules[' + i + ']' + (r && typeof r.id === 'string' ? ' (' + r.id + ')' : ''));
    if (errs.length) return { ok: false, error: errs[0] };
    if (seen.has(r.id)) return { ok: false, error: 'rule id "' + r.id + '" appears twice' };
    if (reserved.has(r.id)) return { ok: false, error: 'rule id "' + r.id + '" is reserved for a built-in gate; rename it' };
    seen.add(r.id);
  }
  return { ok: true, rules: data.rules };
}
/** Read one scope file. Missing = no rules. A symlink, unreadable or invalid file = { ok:false, error } (fail closed). */
function readScopeFile(file) {
  try {
    const stat = inspect(file);
    if (!stat) return { exists: false, ok: true, rules: [] };
    if (stat.isSymbolicLink() || fs.lstatSync(path.dirname(file)).isSymbolicLink()) return { exists: true, ok: false, rules: [], error: 'is a symlink; ThumbGate only reads a real rules file there (replace it in your own terminal)' };
    const v = validateFile(JSON.parse(fs.readFileSync(file, 'utf8')));
    return v.ok ? { exists: true, ok: true, rules: v.rules } : { exists: true, ok: false, rules: [], error: v.error };
  } catch (err) { return { exists: true, ok: false, rules: [], error: 'cannot be read (' + err.message + ')' }; }
}
function writeJsonAtomic(file, data) {
  const tmp = file + '.' + process.pid + '.' + crypto.randomBytes(3).toString('hex') + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}
const versionKey = (r) => JSON.stringify([r.pattern, r.action, r.reason]);
/** r replaces v only when it is v made stricter: same pattern and reason, same or stronger action. */
const dominates = (r, v) => r.pattern === v.pattern && r.reason === v.reason && RANK[r.action] >= RANK[v.action];
/** The ledger: every version the hook recorded. Missing = empty; unreadable or invalid throws (the engine fails closed). */
function readLedger(env = process.env) {
  let raw;
  try { raw = fs.readFileSync(ledgerPath(env), 'utf8'); } catch (err) {
    if (err && err.code === 'ENOENT') return { files: Object.create(null) };
    throw new Error('cannot read the rules ledger ' + ledgerPath(env) + ' (' + ((err && err.code) || 'error') + ')');
  }
  let d = null;
  try { d = JSON.parse(raw); } catch { /* invalid below */ }
  const ok = d && d.version === LEDGER_VERSION && d.files && typeof d.files === 'object'
    && Object.values(d.files).every((e) => e && typeof e === 'object' && Object.values(e).every((list) => Array.isArray(list) && list.every((r) => !validateRule(r).length)));
  if (!ok) throw new Error('the rules ledger ' + ledgerPath(env) + ' is not valid');
  const files = Object.create(null);
  let count = 0;
  for (const [key, entry] of Object.entries(d.files)) { files[key] = Object.assign(Object.create(null), entry); for (const list of Object.values(entry)) count += list.length; }
  if (count > MAX_VERSIONS) throw new Error('the rules ledger holds more than ' + MAX_VERSIONS + ' rule versions');
  return { files };
}
function withVersion(list, r) {
  if (list.some((v) => versionKey(v) === versionKey(r))) return list;
  const at = list.findIndex((v) => dominates(r, v));
  if (at < 0) return list.concat(r);
  const updated = list.slice();
  updated[at] = r;
  return updated.filter((v, i) => i === at || !dominates(r, v));
}
/** Serialize only changes. Re-read under the lock so another hook's commit cannot be overwritten. */
function persistLedger(env, files) {
  const file = ledgerPath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const save = () => {
    const now = readLedger(env).files;
    for (const [key, entry] of Object.entries(files)) {
      const into = now[key] || (now[key] = Object.create(null));
      for (const [id, list] of Object.entries(entry)) into[id] = list.reduce(withVersion, into[id] || []);
    }
    writeJsonAtomic(file, { version: LEDGER_VERSION, files: now });
    readLedger(env);
  };
  for (let attempt = 0; ; attempt += 1) {
    try { return require('./file-ledger-lock').withFileLedgerLock(file + '.write.lock', save); } catch (err) {
      if (err.code !== 'THUMBGATE_LEDGER_BUSY' || attempt >= 2) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
}
function audit(event, env = process.env) {
  try {
    fs.mkdirSync(stateDir(env), { recursive: true, mode: 0o700 });
    fs.appendFileSync(auditPath(env), JSON.stringify({ at: new Date().toISOString(), by: 'hook', ...event }) + '\n', { mode: 0o600 });
  } catch { /* best effort, see the design doc */ }
}
const realOr = (dir) => { try { return fs.realpathSync(dir); } catch { return dir; } };
/** Project scopes: every ancestor (64 levels, home excluded) of the host-named roots that has a .thumbgate folder or ledger entries. */
function scopesFor({ roots = [], env = process.env } = {}, ledgerFiles = Object.create(null)) {
  const h = path.resolve(home(env)), realHome = realOr(h);
  const dirs = [env.THUMBGATE_PROJECT_DIR, env.CLAUDE_PROJECT_DIR, ...roots, process.cwd()].filter((d) => typeof d === 'string' && d.trim());
  const out = new Map();
  // A link into a subdirectory has two distinct chains of inherited rules.
  const starts = dirs.map((d) => path.resolve(d));
  for (const start of new Set([...starts, ...starts.map(realOr)])) {
    for (let d = start, i = 0; i < 64; i += 1) {
      const real = realOr(d);
      const keys = [...new Set(['project:' + real, 'project:' + d])];
      if (d !== h && real !== realHome && !out.has(keys[0]) && (mayExist(path.join(d, '.thumbgate')) || keys.some((k) => ledgerFiles[k]))) out.set(keys[0], { scope: 'project', dir: d, file: projectRulesPath(d), keys });
      const up = path.dirname(d);
      if (up === d) break;
      d = up;
    }
  }
  out.set('global', { scope: 'global', dir: h, file: globalRulesPath(env), keys: ['global'] });
  return [...out.values()];
}
function displayPath(file, env) {
  const h = home(env);
  return file.startsWith(h + path.sep) ? '~/' + path.relative(h, file) : file;
}
function toGate(rule, s, env, reason) {
  return {
    id: rule.id, layer: 'Execution', pattern: rule.pattern, toolNames: ['Bash'], action: ENGINE_ACTION[rule.action],
    severity: rule.action === 'block' ? 'high' : 'medium', source: 'authored:' + s.scope, authored: true,
    message: reason.trim() + ' (Your ' + s.scope + ' rule "' + rule.id + '", recorded from ' + displayPath(s.file, env) + '. Rules only get stricter; docs/authored-rules.md says how to retire one.)',
  };
}
function retainedVersions(keys, files) {
  const kept = Object.create(null);
  for (const key of keys) {
    for (const [id, list] of Object.entries(files[key] || {})) {
      const versions = kept[id] ||= [];
      for (const v of list) if (!versions.some(x => versionKey(x) === versionKey(v))) versions.push(v);
    }
  }
  return kept;
}
/**
 * Gates for the hook. hard = block then ask rules (never downgraded, checked first); soft = warn rules (checked after the
 * built-in gates). Each id keeps every recorded version and always shows its first recorded reason. Only a real hook call
 * (record: true) writes the ledger and the audit log; other callers (dashboard, receipts) only read.
 */
function gatesForEngine({ roots = [], env = process.env, record = false } = {}) {
  const invalid = [];
  let ledger = { files: Object.create(null) }, ledgerOk = true;
  try { ledger = readLedger(env); } catch (err) { ledgerOk = false; invalid.push({ file: null, error: err.message + '. Fix or remove it in your own terminal; agents are refused' }); }
  const scopes = scopesFor({ roots, env }, ledger.files);
  const updates = Object.create(null);
  const versions = [];
  let anyFile = false;
  for (const s of scopes) {
    const state = readScopeFile(s.file);
    anyFile = anyFile || state.exists;
    if (!state.ok) invalid.push({ file: s.file, error: state.error });
    const kept = retainedVersions(s.keys, ledger.files);
    for (const r of state.rules) {
      const list = kept[r.id] || (kept[r.id] = []);
      kept[r.id] = withVersion(list, r);
      if (kept[r.id] === list) continue;
      (updates[s.keys[0]] || (updates[s.keys[0]] = Object.create(null)))[r.id] = kept[r.id];
      if (record) audit({ change: kept[r.id].length > list.length ? 'rule-recorded' : 'rule-tightened', scope: s.scope, file: s.file, id: r.id, rule: r }, env);
    }
    for (const list of Object.values(kept)) for (const v of list) versions.push(toGate(v, s, env, list[0].reason));
  }
  if (record && ledgerOk && Object.keys(updates).length) {
    try { persistLedger(env, updates); } catch (err) { invalid.push({ file: null, error: 'cannot save the rules ledger (' + ((err && err.code) || (err && err.message) || 'error') + ')' }); }
  }
  const hard = [...versions.filter((g) => g.action === 'block'), ...versions.filter((g) => g.action === 'approve')];
  // A hook request loads its own rules. Its gates share time only within this request.
  const budget = {};
  for (const gate of versions) matchBudgets.set(gate, budget);
  const soft = versions.filter((g) => g.action === 'warn');
  if (anyFile || versions.length || invalid.length || mayExist(ledgerPath(env))) hard.unshift({ id: PROTECT_GATE_ID, layer: 'Execution', action: 'block', severity: 'critical', source: 'authored:self-protect', authored: true,
    home: path.resolve(home(env)), cwd: path.resolve(roots[0] || process.cwd()), locations: [path.resolve(stateDir(env)), ...scopes.filter((s) => s.scope === 'project').map((s) => path.join(s.dir, '.thumbgate'))],
    message: 'Changing ThumbGate rule state (a .thumbgate folder, the rules ledger or audit log, or a folder that holds one) from a shell is refused. Tightening a rule is done by editing rules.json.' });
  if (invalid.length) {
    hard.unshift({ id: INVALID_GATE_ID, layer: 'Execution', action: 'block', severity: 'critical', source: 'authored:invalid', authored: true,
      invalidFiles: invalid.filter((i) => i.file).map((i) => path.resolve(i.file)),
      message: 'ThumbGate rules state is invalid, so tool calls are refused until it is fixed (fail closed): '
        + invalid.map((i) => (i.file ? displayPath(i.file, env) + ' ' : '') + i.error).join('; ') + '. Reading files and editing a broken rules.json are allowed.' });
  }
  return { hard, soft };
}
/** Read-only fast path (scripts/read-only-fast-path.js): true sends the call to the full check (some rule applies here). */
function fastPathMatches(input = {}, env = process.env) {
  let files;
  try { files = readLedger(env).files; } catch { return true; }
  const roots = [input.cwd, ...(Array.isArray(input.workspace_roots) ? input.workspace_roots : [])].filter((d) => typeof d === 'string');
  return scopesFor({ roots, env }, files).some((s) => mayExist(s.file) || s.keys.some((k) => files[k] && Object.keys(files[k]).length));
}
/** Brace expansion as bash does it: deploy-pr{o,}d -> deploy-prod deploy-prd. Past 64 words it throws and callers fail closed. */
function braces(word, out = []) {
  const m = /^([\s\S]*?)\{([^{}]*,[^{}]*)\}([\s\S]*)$/.exec(word);
  if (!m) { out.push(word); return out; }
  for (const alt of m[2].split(',')) { braces(m[1] + alt + m[3], out); if (out.length > 64) throw new Error('brace list over 64 words'); }
  return out;
}
/** Each simple command's argv the way bash would likely run it: a lexical guess (security-baseline's reader plus braces), not bash. */
function commandArgv(command) {
  let cmds;
  try { cmds = require('./security-baseline').simpleCommands(String(command).replace(/\x24"/g, '"')); } catch { cmds = null; }
  if (!Array.isArray(cmds)) cmds = [String(command).replace(/\\([\s\S])/g, '$1').replace(/["']/g, '').split(/\s+/)];
  return cmds.map((argv) => argv.flatMap((w) => braces(String(w))));
}
let lastCommand = null, lastTexts = [];
function matchTexts(command) {
  if (command !== lastCommand) { lastTexts = [...new Set([command, ...commandArgv(command).flatMap((a) => [a.join(' '), ...braces(a.join(' '))])])]; lastCommand = command; }
  return lastTexts;
}
const matchBudgets = new WeakMap();
let sandbox = null, script = null;
/**
 * An authored rule matches a shell command (raw or as bash would read it). Each rule gets up to 100 ms, and all rules share
 * one 500 ms deadline per command (a hook call). Over a budget, too long or unreadable: match (fail closed).
 */
function authoredMatches(gate, toolName, toolInput = {}) {
  if (String(toolName) !== 'Bash' || typeof toolInput.command !== 'string' || !gate.pattern) return false;
  const command = toolInput.command, now = Date.now();
  if (command.length > MAX_COMMAND) return true;
  const budget = matchBudgets.get(gate) || {};
  budget.deadlineAt ??= now + TOTAL_BUDGET_MS;
  const left = Math.min(MATCH_BUDGET_MS, budget.deadlineAt - now);
  if (left < 1) return true;
  if (!script) { sandbox = vm.createContext({}); script = new vm.Script('texts.some((t) => re.test(t))'); }
  try { sandbox.re = compilePattern(gate.pattern); sandbox.texts = matchTexts(command); return Boolean(script.runInContext(sandbox, { timeout: Math.ceil(left) })); } catch { return true; }
}
/** matchGate for the fail-closed gate: everything matches except reading files and editing a broken rules file. */
function invalidGateMatches(gate, toolName, toolInput = {}) {
  const tool = String(toolName || '');
  if (/^(?:Read|Glob|Grep|LS|NotebookRead)$/.test(tool)) return false;
  const target = toolInput.file_path || toolInput.path || toolInput.notebook_path;
  return !(/^(?:Edit|Write|MultiEdit)$/.test(tool) && target && (gate.invalidFiles || []).includes(path.resolve(String(target))));
}
// Verbs that can remove or move a folder holding the state (mv: its sources); other writers count only on the state paths.
const MOVERS = new Set(['rm', 'rmdir', 'unlink', 'mv', 'shred', 'find']);
const MUTATING = new Set([...MOVERS, 'cp', 'ln', 'install', 'truncate', 'chmod', 'chown', 'chattr', 'touch', 'mkdir', 'tee', 'dd', 'rsync', 'tar', 'bsdtar', 'unzip', 'sponge', 'ditto']);
const READS = new Set(['cat', 'less', 'head', 'tail', 'jq', 'wc', 'ls', 'stat', 'grep', 'sort', 'uniq', 'diff']);
// An interpreter (or awk, vim, busybox) anywhere in a command that also names a state path: code, stdin, here-docs, pipes.
const INTERPRETER = /(?:^|[\s;&|(){}`'"/])(?:python[\d.]*|node(?:js)?|perl|ruby|php|bash|sh|zsh|dash|ksh|fish|deno|bun|osascript|[gmn]?awk|vim?|nvim|busybox|lua|tclsh|pwsh)(?=$|[\s;&|()<>'"`])/;
const STATE_NAME = /\.thumbgate|authored-rules-ledger|rules-audit\.jsonl/;
const CLASSES = { alpha: 'a-zA-Z', lower: 'a-z', upper: 'A-Z', digit: '0-9', alnum: 'a-zA-Z0-9', space: '\\s', punct: '!-/:-@\\[-`{-~', graph: '!-~', print: ' -~' };
/** One glob segment as a regex, the way bash reads it: [!x] and [^x] negate, [[:alpha:]] classes, * and ? stay in the segment. */
const globSeg = (seg) => seg.replace(/\[([!^]?)(\]?(?:\[:[a-z]+:\]|[^\]])*)\]|(\*)|(\?)|([.+^${}()|\\[\]])/g, globToken);
function globToken(match, neg, body, star, q, esc) {
  if (star) return '[^/]*';
  if (q) return '[^/]';
  if (esc) return '\\' + esc;
  const chars = body.replace(/\\/g, '\\\\').replace(/^\]/, '\\]').replace(/\[:([a-z]+):\]/g, (x, c) => CLASSES[c] || '\\s\\S');
  return '[' + (neg ? '^' : '') + chars + ']';
}
const globPathRe = (p) => new RegExp('^' + p.split('/').map((seg) => (/^[*?[]/.test(seg) ? '(?!\\.)' : '') + globSeg(seg)).join('/') + '$');
const ancestors = (p) => { const out = [p]; while (path.dirname(out[out.length - 1]) !== out[out.length - 1]) out.push(path.dirname(out[out.length - 1])); return out; };
const optVal = (args, names) => { for (const n of names) { const i = args.indexOf(n), eq = args.find((a) => a.startsWith(n + '=')); if (i >= 0 && args[i + 1]) return args[i + 1]; if (eq) return eq.slice(n.length + 1); } return null; };
/** Where a copier or extractor writes a whole tree (rsync, cp -a/-r, tar -x, unzip, ditto), or null. */
function restoreTarget(verb, args) {
  if (verb === 'tar' || verb === 'bsdtar') return args.some((a, i) => (i === 0 && /^-?[A-Za-z]*x/.test(a)) || /^-[A-Za-z]*x/.test(a) || /^--(?:extract|get)$/.test(a)) ? optVal(args, ['-C', '--directory']) || '.' : null;
  if (verb === 'unzip') return optVal(args, ['-d']) || '.';
  if (!/^(?:rsync|cp|ditto)$/.test(verb) || (verb === 'cp' && !args.some((a) => /^-[a-zA-Z]*[aRrT]|^--(?:recursive|archive|no-target)/.test(a)))) return null;
  return optVal(args, ['-t', '--target-directory']) || args.filter((a) => !a.startsWith('-')).pop() || null;
}
const PROTECTED_RECORD = /authored-rules-ledger|rules-audit\.jsonl/;
const EDITOR = /^(?:edit|write|multiedit|notebookedit|str_?replace(?:_editor|_based_edit_tool)?|create_file|write_file|edit_file|apply_?patch|apply_diff|replace|insert|search_replace)$/i;
/** Protect the ledger and audit records, leaving rules.json editable for tightening. */
function protectMatches(gate, toolName, toolInput = {}) {
  const tool = String(toolName || '');
  if (tool !== 'Bash') {
    if (!EDITOR.test(tool)) return false;
    const fields = ['file_path', 'path', 'filePath', 'filename', 'target_file', 'notebook_path', 'file'];
    if (fields.some((key) => PROTECTED_RECORD.test(toolInput[key]))) return true;
    const bodies = typeof toolInput === 'string' ? [toolInput] : Object.values(toolInput);
    const header = /^(?:\*\*\* (?:(?:Add|Delete|Update) File|Move to):|(?:\+\+\+|---)[ \t])(.+)$/gm;
    for (const body of bodies) {
      if (typeof body !== 'string') continue;
      for (const [, target] of body.matchAll(header)) if (PROTECTED_RECORD.test(target)) return true;
    }
    return false;
  }
  const command = String(toolInput.command || '');
  try {
    if (command.length > MAX_COMMAND || shellTouchesState(gate, command)) return true;
    if (!toolInput.cwd) return false;
    const cwd = path.resolve(gate.cwd || process.cwd(), toolInput.cwd);
    return cwd !== gate.cwd && shellTouchesState(gate, command, cwd);
  } catch { return true; }
}
function shellTouchesState(gate, command, cwd = gate.cwd || process.cwd()) {
  if (PROTECTED_RECORD.test(command) && (/[>`]|\x24\(/.test(command) || !commandArgv(command).every((a) => READS.has(path.basename(a[0] || ''))))) return true;
  if (matchTexts(command).some((t) => INTERPRETER.test(t) && STATE_NAME.test(t))) return true;
  const locs = (gate.locations || []).flatMap(ancestors);
  const hits = (w, mover) => {
    const p = path.resolve(cwd, String(w).replace(/^~(?=\/|$)/, gate.home || os.homedir()));
    if (/[*?[]/.test(p)) {
      const re = globPathRe(p);
      const prefix = dir => p.split('/').slice(0, dir.split('/').length).join('/');
      if ((gate.locations || []).some(dir => globPathRe(prefix(dir)).test(dir))) return true;
      return mover && locs.some(dir => re.test(dir));
    }
    return (mover && locs.includes(p)) || /(?:^|\/)\.thumbgate(?:\/|$)/.test(p);
  };
  const redirects = [...command.matchAll(/>{1,2}\|?\s*([^\s;&|<>]+)/g)].flatMap((m) => commandArgv(': ' + m[1]).flatMap((a) => a.slice(1)));
  for (let argv of commandArgv(command)) {
    if (path.basename(argv[0] || '') === 'busybox') argv = argv.slice(1);
    const verb = path.basename(argv[0] || ''), args = argv.slice(1);
    if (verb === 'cd' && args[0]) { cwd = path.resolve(cwd, args[0].replace(/^~(?=\/|$)/, gate.home || os.homedir())); continue; }
    const target = restoreTarget(verb, args);
    if (target && hits(target, true)) return true;
    // A name filter limits the files find selects. Explicit action arguments are independent.
    if (verb === 'find') {
      for (let i = 0; i < args.length; i += 1) {
        if (!/^-(?:exec|ok)(?:dir)?$/.test(args[i])) continue;
        for (i += 1; i < args.length && args[i] !== ';' && args[i] !== '+'; i += 1) {
          const a = args[i];
          if (a !== '{}' && (hits(a, false) || hits(a.slice(a.lastIndexOf('=') + 1), false))) return true;
        }
      }
    }
    // Only a positive name filter before the first action can narrow its scope.
    const action = verb === 'find' ? args.findIndex((a) => /^-(?:delete|exec|ok)/.test(a)) : -1;
    const names = args.slice(0, Math.max(0, action)).filter((a, i) => /^-i?name$/.test(args[i - 1]));
    const safeFind = names.length > 0 && !args.some((a) => /^(?:[!(),]|-(?:not|i?path|i?regex|wholename|o|or))$/.test(a))
      && !names.some((g) => ['.thumbgate', 'rules.json', 'authored-rules-ledger.json', 'rules-audit.jsonl'].some((n) => new RegExp('^' + globSeg(g) + '$', 'i').test(n)));
    const writes = (MUTATING.has(verb) && verb !== 'find') || (action >= 0 && !safeFind) || (/^(?:sed|perl)$/.test(verb) && argv.some((a) => /^-[a-zA-Z]*i/.test(a)));
    const dest = verb === 'mv' ? optVal(args, ['-t', '--target-directory']) || args.filter((a) => !a.startsWith('-')).pop() : null;
    if (writes && args.flatMap((a) => [a, a.slice(a.lastIndexOf('=') + 1)]).some((a) => hits(a, MOVERS.has(verb) && a !== dest))) return true;
  }
  return redirects.some((a) => hits(a, false));
}
module.exports = {
  VERSION, ACTIONS, INVALID_GATE_ID, PROTECT_GATE_ID,
  stateDir, globalRulesPath, projectRulesPath, ledgerPath, auditPath,
  compilePattern, patternProblem, validateRule, validateFile, readScopeFile, readLedger, commandArgv,
  gatesForEngine, fastPathMatches, authoredMatches, invalidGateMatches, protectMatches,
};
