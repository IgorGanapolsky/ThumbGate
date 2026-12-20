'use strict';
/**
 * Claude Cookbook adoption #1 (2026-12-20):
 * "Content policy enforcement with Claude" (Aug 2026) —
 * compile a written policy into deterministic JSON rules, extract typed
 * fields, and produce auditable verdicts from a rule engine that
 * NEVER calls a model. That is ThumbGate's hot path: lessons become
 * rules, rules decide in-process, evidence is quoted, cost is $0.
 */
const crypto = require('node:crypto');

const EFFECTS = Object.freeze(['deny', 'warn', 'allow']);
const OPS = Object.freeze(['contains', 'matches', 'equals', 'gt', 'lt']);
const FIELDS = Object.freeze(['tool', 'command', 'path', 'url', 'text', 'amount']);

/** Typed field extraction from a tool call (no model, no guessing). */
function extractFields(toolCall = {}) {
  const input = toolCall.input || toolCall.args || {};
  const str = (v) => (typeof v === 'string' ? v : '');
  return Object.freeze({
    tool: str(toolCall.tool || toolCall.name),
    command: str(input.command),
    path: str(input.file_path || input.path),
    url: str(input.url),
    text: str(input.text || input.content || toolCall.text),
    amount: typeof input.amount === 'number' ? input.amount : null,
  });
}

function validateRule(rule, i) {
  if (!rule || typeof rule !== 'object') throw new TypeError(`rule[${i}] not an object`);
  if (!rule.id) throw new TypeError(`rule[${i}] missing id`);
  if (!EFFECTS.includes(rule.effect)) throw new TypeError(`rule ${rule.id}: bad effect`);
  if (!FIELDS.includes(rule.field)) throw new TypeError(`rule ${rule.id}: bad field`);
  if (!OPS.includes(rule.op)) throw new TypeError(`rule ${rule.id}: bad op`);
  if (rule.value === undefined || rule.value === '') throw new TypeError(`rule ${rule.id}: empty value`);
  if (rule.op === 'matches') new RegExp(rule.value); // fail at compile, not at gate time
  return Object.freeze({
    id: String(rule.id), effect: rule.effect, tool: rule.tool || null,
    field: rule.field, op: rule.op, value: rule.value,
    reason: String(rule.reason || rule.id),
  });
}

/** Compile rules -> frozen, sorted, hashed policy. Same input, same hash. */
function compilePolicy(rules) {
  if (!Array.isArray(rules) || rules.length === 0) throw new TypeError('policy needs >=1 rule');
  const compiled = rules.map(validateRule).sort((a, b) => a.id.localeCompare(b.id));
  const ids = new Set(compiled.map((r) => r.id));
  if (ids.size !== compiled.length) throw new TypeError('duplicate rule id');
  const hash = crypto.createHash('sha256').update(JSON.stringify(compiled)).digest('hex').slice(0, 16);
  return Object.freeze({ rules: Object.freeze(compiled), hash, version: 1 });
}

/**
 * Parse written policy lines, e.g.
 *   deny: Bash command contains "rm -rf" -- destructive delete
 *   warn: * url contains "prod" -- production surface
 */
function parsePolicyText(text) {
  const rules = [];
  for (const [n, raw] of String(text).split('\n').entries()) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^(deny|warn|allow):\s+(\S+)\s+(\w+)\s+(contains|matches|equals|gt|lt)\s+"([^"]*)"(?:\s+--\s+(.*))?$/);
    if (!m) throw new TypeError(`policy line ${n + 1} unparseable: ${line}`);
    const [, effect, tool, field, op, value, reason] = m;
    rules.push({
      id: `r${rules.length + 1}`, effect, tool: tool === '*' ? null : tool,
      field, op, value: (op === 'gt' || op === 'lt') ? Number(value) : value,
      reason: reason || line,
    });
  }
  return compilePolicy(rules);
}

function ruleMatches(rule, fields) {
  if (rule.tool && rule.tool !== fields.tool) return false;
  const actual = fields[rule.field];
  if (actual === null || actual === '') return false;
  switch (rule.op) {
    case 'contains': return String(actual).toLowerCase().includes(String(rule.value).toLowerCase());
    case 'matches': return new RegExp(rule.value, 'i').test(String(actual));
    case 'equals': return actual === rule.value;
    case 'gt': return typeof actual === 'number' && actual > rule.value;
    case 'lt': return typeof actual === 'number' && actual < rule.value;
    default: return false;
  }
}

/** Auditable verdict: deny > warn > allow, matched ids + quoted evidence. */
function evaluate(policy, toolCall) {
  const fields = extractFields(toolCall);
  const matched = policy.rules.filter((r) => ruleMatches(r, fields));
  const verdict = matched.some((r) => r.effect === 'deny') ? 'deny'
    : matched.some((r) => r.effect === 'warn') ? 'warn' : 'allow';
  return Object.freeze({
    verdict,
    matched: matched.map((r) => r.id),
    reasons: matched.map((r) => r.reason),
    evidence: Object.fromEntries(matched.map((r) => [r.id, String(fields[r.field]).slice(0, 200)])),
    policyHash: policy.hash,
    modelCalled: false,
  });
}

module.exports = { compilePolicy, parsePolicyText, extractFields, evaluate, EFFECTS, OPS, FIELDS };
