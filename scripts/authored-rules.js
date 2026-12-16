'use strict';
// Rules you write first: docs/designs/2026-12-16-authored-rules-core.md. Part 1 is tighten-only: nothing in this
// module loosens, removes or disables a rule. A weaker or removed rule in the file keeps every version the hook
// has recorded until part 2 lets a person retire one in the browser.
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');
const VERSION = 1, LEDGER_VERSION = 2, ACTIONS = Object.freeze(['block', 'ask', 'warn']);
const RANK = Object.freeze({ warn: 1, ask: 2, block: 3 });
const ENGINE_ACTION = Object.freeze({ block: 'block', ask: 'approve', warn: 'warn' });
const RULE_KEYS = new Set(['id', 'pattern', 'action', 'reason', 'tools']);
const FILE_KEYS = new Set(['version', 'rules', '$comment']);
const ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const TOOL_RE = /^[\w.:-]{1,80}$/;
const MAX_RULES = 200, MAX_PATTERN = 400, MAX_REASON = 500, MAX_VERSIONS = 1000;
const INVALID_GATE_ID = 'authored-rules-invalid', PROTECT_GATE_ID = 'authored-rules-self-protect';
const home = (env) => env.HOME || env.USERPROFILE || os.homedir();
const stateDir = (env = process.env) => path.join(home(env), '.thumbgate');
const globalRulesPath = (env = process.env) => path.join(stateDir(env), 'rules.json');
const projectRulesPath = (dir) => path.join(dir, '.thumbgate', 'rules.json');
const auditPath = (env = process.env) => path.join(stateDir(env), 'rules-audit.jsonl');
/** Two copies of the ledger, so deleting one does not reset it (the next hook call restores it from the other). */
function ledgerPaths(env = process.env) {
  return [path.join(stateDir(env), 'authored-rules-ledger.json'), path.join(env.XDG_STATE_HOME || path.join(home(env), '.local', 'state'), 'thumbgate', 'authored-rules-ledger.json')];
}
const lexists = (p) => { try { fs.lstatSync(p); return true; } catch { return false; } };
/** Compile like gates-engine compileGatePattern: an optional leading (?i) / (?ims) sets flags. */
function compilePattern(pattern) {
  let source = String(pattern);
  let flags = '';
  const inline = /^\(\?([a-z]+)\)/.exec(source);
  if (inline && /^[ims]+$/.test(inline[1])) {
    flags = Array.from(new Set(inline[1].split(''))).join('');
    source = source.slice(inline[0].length);
  }
  return new RegExp(source, flags);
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
const BENIGN_PROBES = ['ls', 'git status', 'npm test', 'cat README.md', 'pwd'];
function patternProblem(pattern) {
  if (typeof pattern !== 'string' || !pattern.trim()) return 'pattern is required';
  if (pattern.length > MAX_PATTERN) return 'pattern is longer than ' + MAX_PATTERN + ' characters';
  const risky = repeatRisk(pattern);
  if (risky) return risky;
  let re;
  try { re = compilePattern(pattern); } catch (err) { return 'pattern is not a valid regular expression: ' + err.message; }
  if (re.test('')) return 'pattern matches an empty command, so it would match everything';
  if (BENIGN_PROBES.every((c) => re.test(c))) return 'pattern matches ordinary commands like "ls" and "git status", so it would match everything';
  return null;
}
function validateRule(rule, where = 'rule') {
  const errors = [];
  if (!rule || typeof rule !== 'object' || Array.isArray(rule)) return [where + ' must be an object'];
  for (const k of Object.keys(rule)) if (!RULE_KEYS.has(k)) errors.push(where + ': unknown field "' + k + '"');
  if (typeof rule.id !== 'string' || !ID_RE.test(rule.id)) errors.push(where + ': id must be 2-64 lowercase letters, digits, dots, dashes or underscores');
  const p = patternProblem(rule.pattern);
  if (p) errors.push(where + ': ' + p);
  if (!ACTIONS.includes(rule.action)) errors.push(where + ': action must be one of ' + ACTIONS.join(', '));
  if (typeof rule.reason !== 'string' || !rule.reason.trim() || rule.reason.length > MAX_REASON) errors.push(where + ': reason must be text of 1-' + MAX_REASON + ' characters (it is shown to the agent)');
  if (rule.tools !== undefined && (!Array.isArray(rule.tools) || !rule.tools.length || rule.tools.length > 20 || !rule.tools.every((t) => typeof t === 'string' && TOOL_RE.test(t)))) errors.push(where + ': tools must be a non-empty list of tool names like "Bash"');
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
  if (!lexists(file)) return { exists: false, ok: true, rules: [] };
  if (fs.lstatSync(file).isSymbolicLink() || fs.lstatSync(path.dirname(file)).isSymbolicLink()) return { exists: true, ok: false, rules: [], error: 'is a symlink; ThumbGate only reads a real rules file there (replace it in your own terminal)' };
  try {
    const v = validateFile(JSON.parse(fs.readFileSync(file, 'utf8')));
    return v.ok ? { exists: true, ok: true, rules: v.rules } : { exists: true, ok: false, rules: [], error: v.error };
  } catch (err) { return { exists: true, ok: false, rules: [], error: 'cannot be read (' + err.message + ')' }; }
}
function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.' + crypto.randomBytes(3).toString('hex') + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}
function toolsOf(rule) { return Array.isArray(rule.tools) && rule.tools.length ? [...new Set(rule.tools.map((t) => require('./harness-tool-names').canonicalizeToolCall(t, {}).toolName || t))].sort() : ['Bash']; }
const versionKey = (r) => JSON.stringify([r.pattern, r.action, r.reason, toolsOf(r)]);
/** r replaces v only when it is v made stricter: same pattern and reason, same or stronger action, same or more tools. */
function dominates(r, v) {
  const tools = new Set(toolsOf(r));
  return r.pattern === v.pattern && r.reason === v.reason && RANK[r.action] >= RANK[v.action] && toolsOf(v).every((t) => tools.has(t));
}
/** Both ledger copies merged (every version either holds). A missing copy is empty; an unreadable or invalid one throws. */
function readLedger(env = process.env) {
  const merged = Object.create(null);
  const copies = ledgerPaths(env).map((file) => {
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); } catch (err) {
      if (err && err.code === 'ENOENT') return null;
      throw new Error('cannot read the rules ledger ' + file + ' (' + ((err && err.code) || 'error') + ')');
    }
    let d = null;
    try { d = JSON.parse(raw); } catch { /* invalid below */ }
    const ok = d && d.version === LEDGER_VERSION && d.files && typeof d.files === 'object'
      && Object.values(d.files).every((e) => e && typeof e === 'object' && Object.values(e).every((list) => Array.isArray(list) && list.every((r) => !validateRule(r).length)));
    if (!ok) throw new Error('the rules ledger ' + file + ' is not valid');
    return d;
  });
  let count = 0;
  for (const d of copies.filter(Boolean)) {
    for (const [key, entry] of Object.entries(d.files)) {
      const into = merged[key] || (merged[key] = Object.create(null));
      for (const [id, list] of Object.entries(entry)) {
        const have = into[id] || (into[id] = []);
        for (const r of list) if (!have.some((v) => versionKey(v) === versionKey(r))) { have.push(r); count += 1; }
      }
    }
  }
  if (count > MAX_VERSIONS) throw new Error('the rules ledger holds more than ' + MAX_VERSIONS + ' rule versions');
  const text = JSON.stringify(merged);
  return { files: merged, needsRepair: copies.some(Boolean) && copies.some((d) => !d || JSON.stringify(d.files) !== text) };
}
/** Persist without a lock: write both copies, read back, and merge again if a concurrent hook dropped ours. */
function persistLedger(env, files) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const now = readLedger(env).files;
    for (const [key, entry] of Object.entries(files)) {
      const into = now[key] || (now[key] = Object.create(null));
      for (const [id, list] of Object.entries(entry)) into[id] = list.concat((into[id] || []).filter((v) => !list.some((r) => versionKey(r) === versionKey(v) || dominates(r, v))));
    }
    for (const file of ledgerPaths(env)) writeJsonAtomic(file, { version: LEDGER_VERSION, files: now });
    const back = readLedger(env).files;
    if (Object.entries(files).every(([key, entry]) => Object.entries(entry).every(([id, list]) => list.every((r) => ((back[key] || {})[id] || []).some((v) => versionKey(v) === versionKey(r)))))) return;
  }
}
function audit(event, env = process.env) {
  try {
    fs.mkdirSync(stateDir(env), { recursive: true });
    fs.appendFileSync(auditPath(env), JSON.stringify({ at: new Date().toISOString(), by: 'hook', ...event }) + '\n', { mode: 0o600 });
  } catch { /* best effort, see the design doc */ }
}
const realOr = (dir) => { try { return fs.realpathSync(dir); } catch { return dir; } };
/** Folders whose rules apply: every ancestor of the host-named roots that has a project rules file or ledger entries. */
function scopesFor({ roots = [], env = process.env } = {}, ledgerFiles = Object.create(null)) {
  const h = path.resolve(home(env));
  const dirs = [env.THUMBGATE_PROJECT_DIR, env.CLAUDE_PROJECT_DIR, ...roots, process.cwd()].filter((d) => typeof d === 'string' && d.trim());
  const out = new Map();
  for (const start of dirs) {
    for (let d = path.resolve(start), i = 0; i < 64; i += 1) {
      const keys = [...new Set(['project:' + realOr(d), 'project:' + d])];
      if (d !== h && !out.has(keys[0]) && (lexists(path.join(d, '.thumbgate')) || keys.some((k) => ledgerFiles[k]))) out.set(keys[0], { scope: 'project', dir: d, file: projectRulesPath(d), keys });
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
function toGate(rule, s, env) {
  return {
    id: rule.id, layer: 'Execution', pattern: rule.pattern, toolNames: toolsOf(rule), action: ENGINE_ACTION[rule.action],
    severity: rule.action === 'block' ? 'high' : 'medium', source: 'authored:' + s.scope, authored: true,
    message: rule.reason.trim() + ' (Your ' + s.scope + ' rule "' + rule.id + '" in ' + displayPath(s.file, env) + '.)',
  };
}
/**
 * Gates for the hook. hard = block then ask rules (never downgraded, checked first); soft = warn rules (checked after
 * the built-in gates). Each id keeps every version the hook recorded; a stricter file version replaces the one it tightens.
 */
function gatesForEngine({ roots = [], env = process.env } = {}) {
  const invalid = [];
  let ledger = { files: Object.create(null), needsRepair: false }, ledgerOk = true;
  try { ledger = readLedger(env); } catch (err) { ledgerOk = false; invalid.push({ file: null, error: err.message + '. Fix or remove both ledger copies in your own terminal; agents are refused' }); }
  const scopes = scopesFor({ roots, env }, ledger.files);
  const updates = Object.create(null);
  const versions = [];
  for (const s of scopes) {
    const state = readScopeFile(s.file);
    if (!state.ok) invalid.push({ file: s.file, error: state.error });
    const kept = Object.create(null);
    for (const k of s.keys) for (const [id, list] of Object.entries(ledger.files[k] || {})) for (const v of list) if (!(kept[id] || (kept[id] = [])).some((x) => versionKey(x) === versionKey(v))) kept[id].push(v);
    for (const r of state.rules) {
      const list = kept[r.id] || (kept[r.id] = []);
      if (list.some((v) => versionKey(v) === versionKey(r))) continue;
      const tightened = list.filter((v) => dominates(r, v));
      kept[r.id] = list.filter((v) => !dominates(r, v)).concat([r]);
      (updates[s.keys[0]] || (updates[s.keys[0]] = Object.create(null)))[r.id] = kept[r.id];
      audit({ change: tightened.length ? 'rule-tightened' : 'rule-recorded', scope: s.scope, file: s.file, id: r.id, rule: r }, env);
    }
    for (const list of Object.values(kept)) for (const v of list) versions.push(toGate(v, s, env));
  }
  if (ledgerOk && (Object.keys(updates).length || ledger.needsRepair)) {
    try { persistLedger(env, updates); } catch (err) { invalid.push({ file: null, error: 'cannot save the rules ledger (' + ((err && err.code) || (err && err.message) || 'error') + ')' }); }
  }
  const hard = [...versions.filter((g) => g.action === 'block'), ...versions.filter((g) => g.action === 'approve')];
  const soft = versions.filter((g) => g.action === 'warn');
  if (hard.length || soft.length || invalid.length || ledgerPaths(env).some(lexists)) hard.unshift({ id: PROTECT_GATE_ID, layer: 'Execution', action: 'block', severity: 'critical', source: 'authored:self-protect', authored: true,
    message: 'Changing ThumbGate rule state (the rules ledger, its audit log, or a .thumbgate folder) from a shell, or creating a symlink there, is refused. Edit rules.json with your editor tool instead; tightening is free.' });
  if (invalid.length) {
    hard.unshift({ id: INVALID_GATE_ID, layer: 'Execution', action: 'block', severity: 'critical', source: 'authored:invalid', authored: true,
      invalidFiles: invalid.filter((i) => i.file).map((i) => path.resolve(i.file)),
      message: 'ThumbGate rules state is invalid, so tool calls are refused until it is fixed (fail closed): '
        + invalid.map((i) => (i.file ? displayPath(i.file, env) + ' ' : '') + i.error).join('; ') + '. Reading files and editing a broken rules.json are allowed.' });
  }
  return { hard, soft };
}
/** Read-only fast path (scripts/read-only-fast-path.js): true sends the call to the full check. */
function fastPathMatches(input = {}, env = process.env) {
  if (ledgerPaths(env).some(lexists)) return true;
  const roots = [input.cwd, ...(Array.isArray(input.workspace_roots) ? input.workspace_roots : [])].filter((d) => typeof d === 'string');
  return scopesFor({ roots, env }).some((s) => lexists(s.file));
}
/** Command text as the shell sees it after quotes and backslashes go: ma""ke and m\ake read as make. */
const normalizeCommand = (cmd) => String(cmd || '').replace(/\\([\s\S])/g, '$1').replace(/["']/g, '');
/** An authored rule also matches the normalized command (the engine checks the raw text itself). */
function authoredMatches(gate, toolName, toolInput = {}) {
  if (!gate.pattern || typeof toolInput.command !== 'string' || !(gate.toolNames || ['Bash']).includes(String(toolName))) return false;
  try { return compilePattern(gate.pattern).test(normalizeCommand(toolInput.command)); } catch { return false; }
}
/** matchGate for the fail-closed gate: everything matches except reading files and editing a broken rules file. */
function invalidGateMatches(gate, toolName, toolInput = {}) {
  const tool = String(toolName || '');
  if (/^(?:Read|Glob|Grep|LS|NotebookRead)$/.test(tool)) return false;
  const target = toolInput.file_path || toolInput.path || toolInput.notebook_path;
  return !(/^(?:Edit|Write|MultiEdit)$/.test(tool) && target && (gate.invalidFiles || []).includes(path.resolve(String(target))));
}
const PROTECTED_NAMES = ['.thumbgate', 'authored-rules-ledger.json', 'rules-audit.jsonl'];
const MUTATING = /(?:^|[\s;&|(\x60])(?:rm|rmdir|unlink|mv|cp|ln|install|truncate|shred|chmod|chown|chattr|touch|mkdir|tee|dd|rsync|tar|unzip|sed\s+-i\S*|perl\s+-\S*i\S*|find\s[^;&|]*-(?:delete|exec\S*))(?=\s|$)/;
function globRe(seg) { return new RegExp('^' + seg.replace(/[.+^\x24{}()|\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$'); }
function touchesState(token) {
  const t = token.replace(/\/+$/, '');
  if (/(?:^|\/|~)\.thumbgate(?:\/|$)|state\/thumbgate(?:\/|$)|authored-rules-ledger|rules-audit\.jsonl/.test(t)) return true;
  return t.split('/').some((seg) => /[*?[]/.test(seg) && PROTECTED_NAMES.some((name) => { try { return globRe(seg).test(name); } catch { return true; } }));
}
/** matchGate for self-protect: a shell command that mutates ThumbGate rule state, or an editor write to the ledger or audit log. */
function protectMatches(gate, toolName, toolInput = {}) {
  const tool = String(toolName || '');
  const target = String(toolInput.file_path || toolInput.path || toolInput.notebook_path || '');
  if (tool !== 'Bash') return Boolean(target) && /^(?:Edit|Write|MultiEdit|NotebookEdit)$/.test(tool) && /authored-rules-ledger|rules-audit\.jsonl|state\/thumbgate\//.test(target);
  const cmd = normalizeCommand(toolInput.command);
  const tokens = cmd.split(/[\s;&|()<>\x60]+/).filter(Boolean);
  if (/authored-rules-ledger|rules-audit\.jsonl/.test(cmd) && !/^\s*(?:cat|less|head|tail|jq|wc|ls|stat|grep)\s[^;&|<>\x60\x24]*$/.test(cmd)) return true;
  const redirected = [...cmd.matchAll(/>{1,2}\|?\s*([^\s;&|<>]+)/g)].map((m) => m[1]);
  return redirected.some(touchesState) || (MUTATING.test(cmd) && tokens.some(touchesState));
}
module.exports = {
  VERSION, ACTIONS, INVALID_GATE_ID, PROTECT_GATE_ID,
  stateDir, globalRulesPath, projectRulesPath, ledgerPaths, auditPath,
  compilePattern, patternProblem, validateRule, validateFile, readScopeFile, readLedger, normalizeCommand,
  gatesForEngine, fastPathMatches, authoredMatches, invalidGateMatches, protectMatches,
};
