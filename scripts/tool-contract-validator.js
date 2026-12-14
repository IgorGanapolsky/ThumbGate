'use strict';

/**
 * Tool Contract Validator
 *
 * A dependency-free JSON Schema subset for tool arguments and structured
 * outputs. The validator intentionally fails closed for unsupported schema
 * shapes used at an agent boundary instead of silently accepting them.
 */

const FORMAT_CHECKS = Object.freeze({
  'date-time': (value) => !Number.isNaN(Date.parse(value)) && /T/.test(value),
  email: isEmail,
  uri: (value) => {
    try {
      new URL(value);
      return true;
    } catch {
      return false;
    }
  },
});

function validateToolContract(schema, args) {
  if (!schema) return { valid: true, errors: [] };
  const errors = [];
  validateValue(schema, args, '', errors);
  return { valid: errors.length === 0, errors };
}

function validateStructuredOutput(output, schema) {
  let value = output;
  if (typeof output === 'string') {
    try {
      value = JSON.parse(output);
    } catch (err) {
      return {
        valid: false,
        errors: [`Structured output must be valid JSON: ${err.message}`],
        value: null,
      };
    }
  }
  const result = validateToolContract(schema, value);
  return { ...result, value };
}

function validateConstant(schema, value, path, errors) {
  if (schema.const !== undefined && !deepEqual(value, schema.const)) {
    errors.push(`${label(path)} must equal ${display(schema.const)} (got ${display(value)})`);
  }
}

function validateEnum(schema, value, path, errors) {
  if (!Array.isArray(schema.enum) || schema.enum.some((entry) => deepEqual(entry, value))) return;
  if (path && schema.type === 'string') {
    errors.push(`Parameter '${path}' must be one of [${schema.enum.join(', ')}] (got '${value}')`);
    return;
  }
  errors.push(`${label(path)} must be one of [${schema.enum.map(display).join(', ')}] (got ${display(value)})`);
}

function validateValue(schema, value, path, errors) {
  if (schema === true || !schema) return;
  if (schema === false) {
    errors.push(`${label(path)} is disallowed by schema`);
    return;
  }

  validateConstant(schema, value, path, errors);
  validateEnum(schema, value, path, errors);

  validateCombinators(schema, value, path, errors);

  if (value === undefined) return;
  const allowedTypes = normalizeTypes(schema.type);
  if (allowedTypes.length > 0 && !allowedTypes.some((type) => matchesType(type, value))) {
    errors.push(typeError(path, allowedTypes, value));
    return;
  }

  if (value === null) return;
  const actualType = jsonType(value);
  if (actualType === 'object') validateObject(schema, value, path, errors);
  if (actualType === 'array') validateArray(schema, value, path, errors);
  if (actualType === 'string') validateString(schema, value, path, errors);
  if (actualType === 'number' || actualType === 'integer') validateNumber(schema, value, path, errors);
}

function validateCombinators(schema, value, path, errors) {
  if (Array.isArray(schema.allOf)) {
    for (const child of schema.allOf) validateValue(child, value, path, errors);
  }
  if (Array.isArray(schema.anyOf)) {
    const matches = schema.anyOf.filter((child) => validateChild(child, value).valid).length;
    if (matches === 0) errors.push(`${label(path)} must match at least one anyOf schema`);
  }
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter((child) => validateChild(child, value).valid).length;
    if (matches !== 1) errors.push(`${label(path)} must match exactly one oneOf schema (matched ${matches})`);
  }
  if (schema.not && validateChild(schema.not, value).valid) {
    errors.push(`${label(path)} matches a forbidden schema`);
  }
}

function validateChild(schema, value) {
  const errors = [];
  validateValue(schema, value, '', errors);
  return { valid: errors.length === 0, errors };
}

function validatePropertyCount(schema, keys, path, errors) {
  if (Number.isFinite(schema.minProperties) && keys.length < schema.minProperties) {
    errors.push(`${label(path)} must have at least ${schema.minProperties} properties`);
  }
  if (Number.isFinite(schema.maxProperties) && keys.length > schema.maxProperties) {
    errors.push(`${label(path)} must have at most ${schema.maxProperties} properties`);
  }
}

// Name the allowed values and any keys the caller sent that the schema does not define, so the
// caller can fix the next attempt from the error text alone (e.g. `feedback` sent for `signal`).
function missingParameterHint(schema, value, required) {
  const properties = schema.properties || {};
  const allowed = properties[required] && Array.isArray(properties[required].enum) ? properties[required].enum : null;
  const unrecognized = Object.keys(value).filter((key) => !Object.hasOwn(properties, key));
  let hint = allowed && allowed.length ? ` (allowed values: ${allowed.join(', ')})` : '';
  if (unrecognized.length) hint += `. Received unrecognized: ${unrecognized.map((key) => `'${key}'`).join(', ')}.`;
  return hint;
}

function validateRequiredProperties(schema, value, path, errors) {
  for (const required of schema.required || []) {
    if (value[required] === undefined || value[required] === null || value[required] === '') {
      const requiredPath = joinPath(path, required);
      const message = `Missing required parameter: '${required}'${missingParameterHint(schema, value, required)}`;
      errors.push(path ? `Parameter '${path}': ${message}` : message);
      if (path && requiredPath === path) break;
    }
  }
}

function validateKnownProperties(schema, value, path, errors) {
  const properties = schema.properties || {};
  for (const [key, childSchema] of Object.entries(properties)) {
    if (value[key] === undefined) continue;
    validateValue(childSchema, value[key], joinPath(path, key), errors);
  }
}

function validateAdditionalProperties(schema, value, keys, path, errors) {
  const properties = schema.properties || {};
  for (const key of keys) {
    if (Object.hasOwn(properties, key)) continue;
    if (schema.additionalProperties === false) {
      errors.push(`Unexpected parameter: '${joinPath(path, key)}'`);
    } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
      validateValue(schema.additionalProperties, value[key], joinPath(path, key), errors);
    }
  }
}

function validateObject(schema, value, path, errors) {
  const keys = Object.keys(value);
  validatePropertyCount(schema, keys, path, errors);
  validateRequiredProperties(schema, value, path, errors);
  validateKnownProperties(schema, value, path, errors);
  validateAdditionalProperties(schema, value, keys, path, errors);
}

function validateArray(schema, value, path, errors) {
  if (Number.isFinite(schema.minItems) && value.length < schema.minItems) {
    errors.push(`${label(path)} must contain at least ${schema.minItems} items`);
  }
  if (Number.isFinite(schema.maxItems) && value.length > schema.maxItems) {
    errors.push(`${label(path)} must contain at most ${schema.maxItems} items`);
  }
  if (schema.uniqueItems === true) {
    const serialized = value.map(stableStringify);
    if (new Set(serialized).size !== serialized.length) {
      errors.push(`${label(path)} must contain unique items`);
    }
  }
  if (schema.items) {
    value.forEach((entry, index) => validateValue(schema.items, entry, `${path}[${index}]`, errors));
  }
}

function validateString(schema, value, path, errors) {
  if (Number.isFinite(schema.minLength) && value.length < schema.minLength) {
    errors.push(`${label(path)} must contain at least ${schema.minLength} characters`);
  }
  if (Number.isFinite(schema.maxLength) && value.length > schema.maxLength) {
    errors.push(`${label(path)} must contain at most ${schema.maxLength} characters`);
  }
  if (schema.pattern) {
    let regex;
    try {
      regex = new RegExp(schema.pattern);
    } catch {
      errors.push(`${label(path)} uses invalid schema pattern '${schema.pattern}'`);
      return;
    }
    if (!regex.test(value)) errors.push(`${label(path)} must match pattern ${schema.pattern}`);
  }
  if (schema.format && FORMAT_CHECKS[schema.format] && !FORMAT_CHECKS[schema.format](value)) {
    errors.push(`${label(path)} must match format ${schema.format}`);
  }
}

function validateNumber(schema, value, path, errors) {
  if (Number.isFinite(schema.minimum) && value < schema.minimum) {
    errors.push(`${label(path)} must be >= ${schema.minimum}`);
  }
  if (Number.isFinite(schema.maximum) && value > schema.maximum) {
    errors.push(`${label(path)} must be <= ${schema.maximum}`);
  }
  if (Number.isFinite(schema.exclusiveMinimum) && value <= schema.exclusiveMinimum) {
    errors.push(`${label(path)} must be > ${schema.exclusiveMinimum}`);
  }
  if (Number.isFinite(schema.exclusiveMaximum) && value >= schema.exclusiveMaximum) {
    errors.push(`${label(path)} must be < ${schema.exclusiveMaximum}`);
  }
  if (Number.isFinite(schema.multipleOf) && !isMultipleOf(value, schema.multipleOf)) {
    errors.push(`${label(path)} must be a multiple of ${schema.multipleOf}`);
  }
}

function normalizeTypes(type) {
  if (!type) return [];
  return Array.isArray(type) ? type : [type];
}

function matchesType(type, value) {
  if (type === 'null') return value === null;
  if (type === 'array') return Array.isArray(value);
  if (type === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value);
  if (type === 'integer') return Number.isInteger(value);
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
  return typeof value === type;
}

function isEmail(value) {
  if (typeof value !== 'string' || /\s/.test(value)) return false;
  const atIndex = value.indexOf('@');
  if (atIndex <= 0 || atIndex !== value.lastIndexOf('@')) return false;
  const domain = value.slice(atIndex + 1);
  const dotIndex = domain.lastIndexOf('.');
  return dotIndex > 0 && dotIndex < domain.length - 1;
}

function jsonType(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (Number.isInteger(value)) return 'integer';
  if (typeof value === 'number') return 'number';
  return typeof value;
}

function typeError(path, types, value) {
  const expected = types.length === 1 ? types[0] : types.join(' or ');
  const actual = actualTypeName(value);
  if (!path) return `Expected ${expected}, got ${actual}`;
  return `Parameter '${path}' must be ${article(expected)} ${expected} (got ${actual})`;
}

function actualTypeName(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function article(value) {
  return /^[aeiou]/i.test(value) ? 'an' : 'a';
}

function label(path) {
  return path ? `Parameter '${path}'` : 'Value';
}

function joinPath(parent, child) {
  return parent ? `${parent}.${child}` : child;
}

function display(value) {
  if (typeof value === 'string') return `'${value}'`;
  return stableStringify(value);
}

function stableStringify(value) {
  if (!value || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort((left, right) => left.localeCompare(right));
  const properties = keys.map((key) => [
    JSON.stringify(key),
    stableStringify(value[key]),
  ].join(':'));
  return ['{', properties.join(','), '}'].join('');
}

function deepEqual(a, b) {
  return stableStringify(a) === stableStringify(b);
}

function isMultipleOf(value, multiple) {
  const quotient = value / multiple;
  return Math.abs(quotient - Math.round(quotient)) < Number.EPSILON * 10;
}


// ---- PreToolUse schema check -------------------------------------------------
// Validates an MCP tool call's arguments against the tool's inputSchema before
// the safety and learned-rule layers run. The hook payload never carries the
// schema, so it is resolved locally: ThumbGate's own registry, plus an optional
// cache of other servers' tools/list at THUMBGATE_MCP_SCHEMA_CACHE
// ({ "<server>": { "<tool>": <inputSchema> } }). No schema -> skip silently.
// Local, synchronous, no network. Warn by default; the caller denies in strict mode.
const OWN_TOOL_RE = /^mcp__(?:.+__)?thumbgate__(.+)$/i;
const SERVER_TOOL_RE = /^mcp__(.+?)__(.+)$/;
let ownSchemas = null;
let cacheState = { file: null, mtimeMs: 0, data: null };

function loadOwnSchemas() {
  if (!ownSchemas) {
    ownSchemas = new Map();
    for (const tool of require('./tool-registry').TOOLS) ownSchemas.set(tool.name, tool.inputSchema);
  }
  return ownSchemas;
}

function loadSchemaCache(env) {
  const file = env.THUMBGATE_MCP_SCHEMA_CACHE;
  if (!file) return null;
  try {
    const fs = require('node:fs');
    const mtimeMs = fs.statSync(file).mtimeMs;
    if (cacheState.file !== file || cacheState.mtimeMs !== mtimeMs) {
      cacheState = { file, mtimeMs, data: JSON.parse(fs.readFileSync(file, 'utf8')) };
    }
    return cacheState.data;
  } catch {
    return null;
  }
}

function resolveInputSchema(toolName, env = process.env) {
  const name = String(toolName || '');
  const own = OWN_TOOL_RE.exec(name);
  if (own) return loadOwnSchemas().get(own[1]) || null;
  const remote = SERVER_TOOL_RE.exec(name);
  const cache = remote && loadSchemaCache(env);
  const schema = cache && cache[remote[1]] && cache[remote[1]][remote[2]];
  return schema && typeof schema === 'object' ? schema : null;
}

// Caller-identity fields the MCP server strips before its own contract check
// (adapters/mcp/server-stdio.js); mirror that so the hook agrees with the server.
const CALLER_IDENTITY_ARGS = ['clientId', 'sessionId', 'agentId', 'mcpClient', 'mcpSessionId'];

function withoutUndeclaredIdentity(schema, input) {
  const declared = schema.properties || {};
  if (!CALLER_IDENTITY_ARGS.some((key) => key in input && !(key in declared))) return input;
  const copy = { ...input };
  for (const key of CALLER_IDENTITY_ARGS) if (!(key in declared)) delete copy[key];
  return copy;
}

function valueAtPath(input, dotted) {
  let cur = input;
  for (const part of dotted.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = cur[part.replace(/\[\d+\]$/, '')];
  }
  return cur;
}

// JSON Schema `required` means the key is present; ThumbGate's own contracts are
// stricter (empty string / null count as missing). For another server's schema,
// drop "missing" errors whose key is present, or whose path cannot be resolved.
function presenceOnlyRequired(errors, input) {
  return errors.filter((message) => {
    const m = /^(?:Parameter '([^']+)': )?Missing required parameter: '([^']+)'/.exec(message);
    if (!m) return true;
    const parent = m[1] ? valueAtPath(input, m[1]) : input;
    if (parent === null || typeof parent !== 'object') return false;
    return !Object.hasOwn(parent, m[2]);
  });
}

function checkMcpToolInput(toolName, toolInput, env = process.env) {
  if (!String(toolName || '').startsWith('mcp__')) return { checked: false, valid: true, errors: [] };
  const schema = resolveInputSchema(toolName, env);
  if (!schema) return { checked: false, valid: true, errors: [] };
  const input = withoutUndeclaredIdentity(schema, toolInput && typeof toolInput === 'object' ? toolInput : {});
  const result = validateToolContract(schema, input);
  const errors = OWN_TOOL_RE.test(String(toolName)) ? result.errors : presenceOnlyRequired(result.errors, input);
  return { checked: true, valid: errors.length === 0, errors };
}

// A strict-mode schema denial never reaches the MCP server, so record it here (AGENTS.md: every MCP attempt emits tool KPI telemetry).
function recordSchemaDenial(toolName) {
  try {
    require('./tool-kpi-tracker').recordToolCall({ toolName, serverName: 'pretooluse-hook', latencyMs: 0, success: false, outcome: 'blocked', blocked: true, metadata: { gate: 'schema', denied: true } });
  } catch { /* telemetry must never break the hook */ }
}

module.exports = {
  checkMcpToolInput,
  recordSchemaDenial,
  validateStructuredOutput,
  validateToolContract,
};
