'use strict';

/**
 * policy-pack.js — a vendor's recommended control as a gate rule, with no code change.
 *
 * A policy pack is one JSON file a partner (or a customer's security team) can ship:
 * a control the vendor publicly recommends, expressed as a match pattern, an action and
 * the citation it came from. This module validates the pack and compiles it into the gate
 * objects ThumbGate's engine already loads (`id`, `pattern`, `action`), so adopting a new
 * vendor control is a reviewable data change, not a patch to the engine.
 *
 * Rules are deliberately narrow:
 * - `pattern` is a JavaScript regular expression source, compiled case-insensitively here
 *   and rejected if it cannot compile or if it nests quantifiers (a cheap ReDoS guard).
 * - `action` is `block` or `warn` only. A pack cannot absent, delete or rewrite the
 *   customer's own gates; it adds gates.
 * - every rule must cite a source with a URL and a date, so a rule can be audited back to
 *   the vendor statement it came from.
 */

const fs = require('node:fs');
const path = require('node:path');

const SCHEMA_VERSION = 1;
const ACTIONS = Object.freeze(['block', 'warn']);
const MAX_PATTERN_LENGTH = 500;
const NESTED_QUANTIFIER = /(\([^)]*[+*][^)]*\)[+*])/;

class PolicyPackError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.name = 'PolicyPackError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new PolicyPackError(code, message);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function requireString(value, field, code = 'missing_field') {
  if (typeof value !== 'string' || !value.trim()) fail(code, `${field} must be a non-empty string`);
  return value.trim();
}

function validateSource(source, index) {
  if (!isPlainObject(source)) fail('bad_source', `sources[${index}] must be an object`);
  const id = requireString(source.id, `sources[${index}].id`);
  const url = requireString(source.url, `sources[${index}].url`);
  if (!/^https:\/\//.test(url)) fail('bad_source_url', `sources[${index}].url must be an https URL`);
  const date = requireString(source.date, `sources[${index}].date`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) fail('bad_source_date', `sources[${index}].date must be YYYY-MM-DD`);
  return { id, url, date, title: typeof source.title === 'string' ? source.title.trim() : '' };
}

function validateRule(rule, index, sourceIds) {
  if (!isPlainObject(rule)) fail('bad_rule', `rules[${index}] must be an object`);
  const id = requireString(rule.id, `rules[${index}].id`);
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(id)) fail('bad_rule_id', `rules[${index}].id must be kebab-case`);

  if (!isPlainObject(rule.match)) fail('bad_rule_match', `rules[${index}].match must be an object`);
  const pattern = requireString(rule.match.pattern, `rules[${index}].match.pattern`);
  if (pattern.length > MAX_PATTERN_LENGTH) fail('pattern_too_long', `rules[${index}].match.pattern exceeds ${MAX_PATTERN_LENGTH} characters`);
  if (NESTED_QUANTIFIER.test(pattern)) fail('pattern_redos', `rules[${index}].match.pattern nests quantifiers`);
  try {
    // eslint-disable-next-line no-new
    new RegExp(pattern, 'i');
  } catch (error) {
    fail('pattern_invalid', `rules[${index}].match.pattern does not compile: ${error.message}`);
  }

  const action = requireString(rule.action, `rules[${index}].action`);
  if (!ACTIONS.includes(action)) fail('bad_action', `rules[${index}].action must be one of ${ACTIONS.join(', ')}`);

  const message = requireString(rule.message, `rules[${index}].message`);
  const sourceId = requireString(rule.source, `rules[${index}].source`);
  if (!sourceIds.has(sourceId)) fail('unknown_source', `rules[${index}].source "${sourceId}" is not in sources`);

  return {
    id,
    pattern,
    action,
    message,
    source: sourceId,
    severity: typeof rule.severity === 'string' ? rule.severity.trim() : 'medium',
  };
}

/** Validate a pack. Throws PolicyPackError with a code a caller can branch on. */
function validatePolicyPack(pack) {
  if (!isPlainObject(pack)) fail('bad_pack', 'policy pack must be a JSON object');
  if (pack.schemaVersion !== SCHEMA_VERSION) fail('bad_schema_version', `schemaVersion must be ${SCHEMA_VERSION}`);
  const packId = requireString(pack.packId, 'packId');
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(packId)) fail('bad_pack_id', 'packId must be kebab-case');
  requireString(pack.vendor, 'vendor');
  requireString(pack.version, 'version');
  if (typeof pack.title === 'string' && !pack.title.trim()) fail('bad_title', 'title cannot be blank');

  if (!Array.isArray(pack.sources) || pack.sources.length === 0) fail('no_sources', 'sources must list at least one citation');
  const sources = pack.sources.map(validateSource);
  const sourceIds = new Set(sources.map((s) => s.id));
  if (sourceIds.size !== sources.length) fail('duplicate_source', 'source ids must be unique');

  if (!Array.isArray(pack.rules) || pack.rules.length === 0) fail('no_rules', 'rules must list at least one rule');
  const rules = pack.rules.map((rule, index) => validateRule(rule, index, sourceIds));
  if (new Set(rules.map((r) => r.id)).size !== rules.length) fail('duplicate_rule', 'rule ids must be unique');

  return {
    schemaVersion: SCHEMA_VERSION,
    packId,
    vendor: pack.vendor.trim(),
    version: pack.version.trim(),
    title: typeof pack.title === 'string' ? pack.title.trim() : '',
    sources,
    rules,
  };
}

/**
 * Compile a validated pack into engine gate objects.
 * `pattern` and `action` are the fields the gate engine reads; the rest is provenance that
 * travels with the gate so a receipt can name the vendor statement behind a block.
 */
function compilePolicyPack(pack) {
  const valid = validatePolicyPack(pack);
  const sourcesById = new Map(valid.sources.map((s) => [s.id, s]));
  const gates = valid.rules.map((rule) => {
    const source = sourcesById.get(rule.source);
    return {
      id: `pack:${valid.packId}:${rule.id}`,
      pattern: rule.pattern,
      action: rule.action,
      message: rule.message,
      severity: rule.severity,
      policyPack: { packId: valid.packId, vendor: valid.vendor, version: valid.version },
      evidence: { url: source.url, date: source.date, title: source.title, sourceId: source.id },
    };
  });
  return {
    packId: valid.packId,
    vendor: valid.vendor,
    version: valid.version,
    title: valid.title,
    gates,
    sources: valid.sources,
  };
}

/** Read, validate and compile a pack file. */
function loadPolicyPackFile(filePath) {
  const resolved = path.resolve(filePath);
  let raw;
  try {
    raw = fs.readFileSync(resolved, 'utf8');
  } catch (error) {
    fail('pack_unreadable', `${resolved}: ${error.code || error.message}`);
  }
  let pack;
  try {
    pack = JSON.parse(raw);
  } catch (error) {
    fail('pack_unparseable', `${resolved}: ${error.message}`);
  }
  return compilePolicyPack(pack);
}

module.exports = {
  SCHEMA_VERSION,
  ACTIONS,
  PolicyPackError,
  validatePolicyPack,
  compilePolicyPack,
  loadPolicyPackFile,
};
