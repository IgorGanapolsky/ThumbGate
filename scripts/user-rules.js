'use strict';

/**
 * user-rules.js: rules a person writes ahead of time (design: docs/designs/2026-12-16-user-managed-gates.md).
 *
 * Store: <feedbackDir>/custom-gates.json, one project each. A rule warns by default; `block` refuses the call.
 * The gates engine loads the store on every hook call (gatesFromRules), so a saved change applies on the next
 * agent command. Mutators need an `actor` that only the person-only surfaces pass (CLI after its terminal checks,
 * dashboard after its session, project and APPROVE checks). The actor is a label, not authentication: the
 * protection is the hook deny and the store's self-protect pattern.
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const STORE_FILE = 'custom-gates.json';
const REMOVED_FILE = 'custom-gates-removed.json';
const MAX_RULES = 100;
const MAX_PATTERN = 300;
const MAX_MESSAGE = 300;
const MIN_LITERAL = 3;
const MATCH_WINDOW = 10000;
const REGEX_BUDGET_MS = 50;
const ACTORS = new Set(['person-cli', 'person-browser']);
const BASE_TOOLS = new Set(['Bash', 'Write', 'Edit', 'MultiEdit', 'WebFetch']);
const BENIGN_COMMANDS = ['ls', 'git status', 'echo hi', 'npm test', 'pwd'];
const LOCK_DEADLINE_MS = 3000;
const LOCK_STALE_MS = 10000;

function feedbackDirOf(options = {}) {
  if (options.feedbackDir) return options.feedbackDir;
  return require('./feedback-paths').resolveFeedbackDir(options);
}

function scoped(file) {
  try { return require('./feedback-scope').assertScopedDataPath(file); } catch (err) { throw err; }
}

function storePath(options = {}) { return scoped(path.join(feedbackDirOf(options), STORE_FILE)); }
function removedPath(options = {}) { return scoped(path.join(feedbackDirOf(options), REMOVED_FILE)); }

function readStore(options = {}) {
  const file = storePath(options);
  const empty = { version: 1, rules: [] };
  let stat;
  try { stat = fs.lstatSync(file); } catch { return empty; }
  if (stat.isSymbolicLink()) return { ...empty, error: `${file} is a symbolic link; refused.` };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const rules = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.rules) ? parsed.rules : null);
    if (!rules) return { ...empty, error: `${file} has no "rules" array.` };
    return { version: 1, rules: rules.filter((r) => r && typeof r === 'object') };
  } catch (err) {
    return { ...empty, error: `${file} cannot be read: ${err.message}` };
  }
}

function sleep(ms) { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* best effort */ } }

function withLock(file, fn) {
  const lock = `${file}.lock`;
  const deadline = Date.now() + LOCK_DEADLINE_MS;
  for (;;) {
    try { fs.mkdirSync(lock); break; } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      try { if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) { fs.rmdirSync(lock); continue; } } catch { /* raced */ }
      if (Date.now() > deadline) throw new Error('The rules file is busy; try again.');
      sleep(25);
    }
  }
  try { return fn(); } finally { try { fs.rmdirSync(lock); } catch { /* already gone */ } }
}

function writeAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

// ---------------------------------------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------------------------------------

function literalText(pattern) {
  return pattern.replace(/\\./g, '').replace(/[\^$.*+?()[\]{}|]/g, '');
}

// A quantified group that holds another quantifier or an alternation, such as (a+)+, (.*)* or (x|xx)+.
function hasQuantifiedComplexGroup(pattern) {
  const stack = [];
  let inClass = false;
  for (let i = 0; i < pattern.length; i += 1) {
    const c = pattern[i];
    if (c === '\\') { i += 1; continue; }
    if (inClass) { if (c === ']') inClass = false; continue; }
    if (c === '[') { inClass = true; continue; }
    if (c === '(') { stack.push({ complex: false }); continue; }
    if (c === '|') { if (stack.length) stack[stack.length - 1].complex = true; continue; }
    if (c === '*' || c === '+' || (c === '{' && /^\{\d+,/.test(pattern.slice(i)))) { if (stack.length) stack[stack.length - 1].complex = true; continue; }
    if (c === ')') {
      const group = stack.pop();
      if (!group) continue;
      const next = pattern[i + 1];
      const quantified = next === '*' || next === '+' || (next === '{' && /^\{\d+,/.test(pattern.slice(i + 1)));
      if (quantified && group.complex) return true;
      if (stack.length && (group.complex || quantified)) stack[stack.length - 1].complex = true;
    }
  }
  return false;
}

function regexTimedOut(re, text) {
  try {
    vm.runInNewContext('re.test(text)', { re, text }, { timeout: REGEX_BUDGET_MS });
    return false;
  } catch (err) {
    return /timed out/i.test(String(err && err.message));
  }
}

function adversarialStrings(pattern) {
  const lit = Array.from(new Set(literalText(pattern).split('')));
  const cut = (s) => s.repeat(Math.ceil(MATCH_WINDOW / Math.max(1, s.length))).slice(0, MATCH_WINDOW);
  const out = [cut('a'), cut(' '), cut('a!'), cut('ab ')];
  for (const ch of lit.slice(0, 12)) out.push(cut(ch), cut(ch + '!'));
  if (lit.length) out.push(cut(lit.join('')), cut(lit.join('') + '!'));
  return out;
}

function validatePattern(pattern) {
  if (typeof pattern !== 'string' || !pattern.trim()) return 'Give a pattern.';
  if (pattern.length > MAX_PATTERN) return `The pattern is over ${MAX_PATTERN} characters. Shorten it.`;
  if (/^\(\?[a-z]+\)/.test(pattern)) return 'Leave out the leading flag group such as (?i); rules are always case-insensitive.';
  let re;
  try { re = new RegExp(pattern, 'i'); } catch (err) { return `Cannot read the pattern as a regex: ${err.message}`; }
  if (literalText(pattern).length < MIN_LITERAL) return `The pattern needs at least ${MIN_LITERAL} literal characters, so it cannot match nearly everything.`;
  if (re.test('') || BENIGN_COMMANDS.some((cmd) => re.test(cmd))) return 'The pattern matches ordinary harmless commands (such as "ls" or "git status"). Make it more specific.';
  if (hasQuantifiedComplexGroup(pattern)) return 'The pattern repeats a group that itself repeats or has alternatives, such as (a+)+ or (x|xx)+, which can hang the hook. Simplify it.';
  for (const text of adversarialStrings(pattern)) {
    if (regexTimedOut(re, text)) return 'The pattern is too slow on long input. Simplify it.';
  }
  return null;
}

function validateTools(toolNames) {
  const list = toolNames === undefined || toolNames === null ? ['Bash'] : (Array.isArray(toolNames) ? toolNames : String(toolNames).split(','));
  const names = list.map((n) => String(n).trim()).filter(Boolean);
  if (!names.length) return { error: 'Name at least one tool.' };
  for (const name of names) {
    const ok = BASE_TOOLS.has(name) || (/^mcp__[A-Za-z0-9_.-]+$/.test(name) && !name.includes('*'));
    if (!ok) return { error: `Unknown tool "${name}". Use ${Array.from(BASE_TOOLS).join(', ')} or an exact MCP tool name starting mcp__ (no wildcards).` };
  }
  return { names: Array.from(new Set(names)) };
}

function validate(input = {}, { partial = false } = {}) {
  const out = {};
  if (!partial || input.pattern !== undefined) {
    const err = validatePattern(input.pattern);
    if (err) return { ok: false, error: err };
    out.pattern = input.pattern;
  }
  if (!partial || input.toolNames !== undefined) {
    const tools = validateTools(input.toolNames);
    if (tools.error) return { ok: false, error: tools.error };
    out.toolNames = tools.names;
  }
  if (!partial || input.action !== undefined) {
    const action = input.action === undefined || input.action === '' ? 'warn' : String(input.action);
    if (action !== 'warn' && action !== 'block') return { ok: false, error: 'Action must be warn or block.' };
    out.action = action;
  }
  if (input.message !== undefined || !partial) {
    const message = input.message === undefined || input.message === null ? '' : String(input.message).trim();
    if (message.length > MAX_MESSAGE) return { ok: false, error: `The message is over ${MAX_MESSAGE} characters.` };
    out.message = message;
  }
  if (input.name !== undefined) {
    const name = String(input.name).trim().slice(0, 80);
    out.name = name;
  }
  return { ok: true, value: out };
}

// ---------------------------------------------------------------------------------------------------------
// Preview (advisory: replays the audit trail; no command canonicalisation)
// ---------------------------------------------------------------------------------------------------------

function preview({ pattern, tool, days = 30, entries } = {}) {
  const error = validatePattern(pattern);
  if (error) return { ok: false, error };
  const result = require('./rule-preview').previewRule({ pattern, tool, days, entries });
  return { ...result, approximate: true };
}

// ---------------------------------------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------------------------------------

function slug(text) {
  return String(text || 'rule').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'rule';
}

function requireActor(options) {
  if (!options || !ACTORS.has(options.actor)) return { ok: false, refused: true, error: 'Only the person can change rules: use `thumbgate rules` in your own terminal or the dashboard page.' };
  return null;
}

function projectKeyFor(options) {
  if (options.projectKey) return options.projectKey;
  const { projectForCapture } = require('./project-identity');
  return projectForCapture({ cwd: options.cwd }, { cwd: options.cwd, env: options.env }).projectKey;
}

function audit(options, id, what) {
  try {
    require('./audit-trail').recordAuditEvent({
      toolName: 'thumbgate-rules',
      toolInput: { ruleId: id, change: what },
      decision: 'rule-change',
      gateId: id,
      source: 'person-rules',
      message: `rule ${what} by the person (${options.actor})`,
      feedbackDir: options.feedbackDir,
    });
  } catch { /* the log is best effort */ }
}

function mutate(options, fn) {
  const refusal = requireActor(options);
  if (refusal) return refusal;
  const file = storePath(options);
  try {
    return withLock(file, () => {
      const store = readStore(options);
      if (store.error) return { ok: false, error: store.error };
      const result = fn(store);
      if (result && result.ok && result.write !== false) writeAtomic(file, { version: 1, rules: store.rules });
      return result;
    });
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

let builtinIds = null;
function builtinGateIds() {
  if (builtinIds) return builtinIds;
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'gates', 'default.json'), 'utf8'));
    builtinIds = new Set((cfg.gates || []).map((g) => g && g.id).filter(Boolean));
  } catch { builtinIds = new Set(); }
  return builtinIds;
}

function create(input = {}, options = {}) {
  const checked = validate(input);
  if (!checked.ok) return checked;
  let projectKey;
  try { projectKey = projectKeyFor(options); } catch (err) { return { ok: false, error: `Cannot tell which project this is: ${err.message}` }; }
  if (!projectKey || projectKey === 'unassigned') {
    return { ok: false, error: 'This folder has no project identity yet (a rule needs a project with a git remote or a recorded identity), so a rule cannot be attached to it.' };
  }
  return mutate(options, (store) => {
    if (store.rules.length >= MAX_RULES) return { ok: false, error: `A project can hold ${MAX_RULES} rules.` };
    const base = `user-${slug(input.name || checked.value.pattern)}`;
    const taken = new Set(store.rules.map((r) => r.id));
    let id = base;
    while (taken.has(id) || builtinGateIds().has(id)) id = `${base}-${Math.random().toString(36).slice(2, 6)}`;
    const now = new Date().toISOString();
    const rule = {
      id,
      name: checked.value.name || input.pattern.slice(0, 40),
      pattern: checked.value.pattern,
      toolNames: checked.value.toolNames,
      action: checked.value.action,
      message: checked.value.message,
      disabled: false,
      projectKey,
      createdAt: now,
      updatedAt: now,
    };
    store.rules.push(rule);
    audit(options, id, 'created');
    return { ok: true, rule };
  });
}

function update(id, patch = {}, options = {}) {
  const checked = validate(patch, { partial: true });
  if (!checked.ok) return checked;
  return mutate(options, (store) => {
    const rule = store.rules.find((r) => r.id === id);
    if (!rule) return { ok: false, error: `No rule with id ${id}.` };
    Object.assign(rule, checked.value, { updatedAt: new Date().toISOString() });
    audit(options, id, 'updated');
    return { ok: true, rule };
  });
}

function setDisabled(id, disabled, options = {}) {
  return mutate(options, (store) => {
    const rule = store.rules.find((r) => r.id === id);
    if (!rule) return { ok: false, error: `No rule with id ${id}.` };
    rule.disabled = Boolean(disabled);
    rule.updatedAt = new Date().toISOString();
    audit(options, id, disabled ? 'disabled' : 'enabled');
    return { ok: true, rule };
  });
}

function remove(id, options = {}) {
  return mutate(options, (store) => {
    const index = store.rules.findIndex((r) => r.id === id);
    if (index < 0) return { ok: false, error: `No rule with id ${id}.` };
    const [rule] = store.rules.splice(index, 1);
    const removedFile = removedPath(options);
    let tomb = [];
    try { tomb = JSON.parse(fs.readFileSync(removedFile, 'utf8')); } catch { tomb = []; }
    if (!Array.isArray(tomb)) tomb = [];
    tomb.push({ removedAt: new Date().toISOString(), rule });
    writeAtomic(removedFile, tomb);
    audit(options, id, 'removed');
    return { ok: true, rule };
  });
}

function list(options = {}) {
  const store = readStore(options);
  return { rules: store.rules, error: store.error || null };
}

function get(id, options = {}) {
  return readStore(options).rules.find((r) => r.id === id) || null;
}

// ---------------------------------------------------------------------------------------------------------
// Engine hook
// ---------------------------------------------------------------------------------------------------------

/**
 * Gates for the engine. `projectKey` is the current project's key; a rule stamped with another key is skipped
 * so a copied store cannot apply elsewhere. Returns { gates, blockIds, error }.
 */
function gatesFromRules(options = {}) {
  const store = readStore(options);
  if (store.error) {
    process.stderr.write(`[thumbgate] custom rules not loaded: ${store.error}\n`);
    return { gates: [], blockIds: [], error: store.error };
  }
  const gates = [];
  const blockIds = [];
  for (const rule of store.rules) {
    if (!rule || rule.disabled === true || typeof rule.id !== 'string' || !rule.id.startsWith('user-')) continue;
    if (validatePatternQuick(rule.pattern)) continue;
    const gate = {
      id: rule.id,
      name: rule.name,
      layer: 'Execution',
      pattern: `(?i)${rule.pattern}`,
      toolNames: Array.isArray(rule.toolNames) && rule.toolNames.length ? rule.toolNames : ['Bash'],
      action: rule.action === 'block' ? 'block' : 'warn',
      severity: 'high',
      message: rule.message || `Your rule "${rule.name || rule.id}" matched this call.`,
      source: 'manual',
      userRule: true,
      scope: 'project',
      projectKey: rule.projectKey,
    };
    gates.push(gate);
    if (gate.action === 'block') blockIds.push(gate.id);
  }
  return { gates, blockIds, error: null };
}

function validatePatternQuick(pattern) {
  if (typeof pattern !== 'string' || !pattern || pattern.length > MAX_PATTERN) return 'bad';
  try { new RegExp(pattern, 'i'); return null; } catch { return 'bad'; }
}

// Test and match helper: the first and last MATCH_WINDOW characters of a text.
function windowText(text) {
  const s = String(text || '');
  if (s.length <= MATCH_WINDOW * 2) return [s];
  return [s.slice(0, MATCH_WINDOW), s.slice(-MATCH_WINDOW)];
}

module.exports = {
  STORE_FILE, REMOVED_FILE, MAX_RULES, MATCH_WINDOW, ACTORS,
  storePath, removedPath, readStore, validate, validatePattern, hasQuantifiedComplexGroup, preview,
  create, update, setDisabled, remove, list, get, gatesFromRules, windowText,
};
