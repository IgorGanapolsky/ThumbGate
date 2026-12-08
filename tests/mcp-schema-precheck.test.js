'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { checkMcpToolInput } = require('../scripts/tool-contract-validator');
const { TOOLS } = require('../scripts/tool-registry');

const HOOK = path.join(__dirname, '..', 'scripts', 'hook-pre-tool-use.js');
const NAME = 'mcp__thumbgate__capture_feedback';

test('valid ThumbGate MCP call passes the schema layer', () => {
  const r = checkMcpToolInput(NAME, { signal: 'down', context: 'x' });
  assert.deepEqual([r.checked, r.valid], [true, true]);
});

test('missing required, wrong enum and unexpected property are reported', () => {
  assert.equal(checkMcpToolInput(NAME, {}).valid, false);
  assert.equal(checkMcpToolInput(NAME, { signal: 'sideways' }).valid, false);
  const extra = checkMcpToolInput(NAME, { signal: 'up', rm: '-rf' });
  assert.equal(extra.valid, false);
  assert.match(extra.errors.join(' '), /Unexpected parameter/);
});

test('prefixed server names (remote-devices) resolve to the same schema', () => {
  assert.equal(checkMcpToolInput('mcp__remote-devices__thumbgate__capture_feedback', {}).valid, false);
});

test('unknown servers and non-MCP tools are skipped silently', () => {
  assert.deepEqual(checkMcpToolInput('mcp__other__thing', { a: 1 }), { checked: false, valid: true, errors: [] });
  assert.equal(checkMcpToolInput('Bash', { command: 'ls' }).checked, false);
  assert.equal(checkMcpToolInput('mcp__thumbgate__not_a_tool', {}).checked, false);
});

test('cached tools/list schemas for other servers are honored', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-schema-'));
  const file = path.join(dir, 'cache.json');
  fs.writeFileSync(file, JSON.stringify({ acme: { send: { type: 'object', required: ['to'], properties: { to: { type: 'string' } }, additionalProperties: false } } }));
  const env = { THUMBGATE_MCP_SCHEMA_CACHE: file };
  assert.equal(checkMcpToolInput('mcp__acme__send', { to: 'a' }, env).valid, true);
  assert.equal(checkMcpToolInput('mcp__acme__send', { to: 5 }, env).valid, false);
  assert.equal(checkMcpToolInput('mcp__acme__send', {}, { THUMBGATE_MCP_SCHEMA_CACHE: path.join(dir, 'missing.json') }).checked, false);
});

test('every advertised tool accepts an empty-or-minimal valid payload shape check without throwing', () => {
  for (const t of TOOLS) assert.doesNotThrow(() => checkMcpToolInput(`mcp__thumbgate__${t.name}`, {}));
});

test('hot path stays well under a millisecond per call after warm-up', () => {
  checkMcpToolInput(NAME, { signal: 'up' });
  const n = 2000;
  const start = process.hrtime.bigint();
  for (let i = 0; i < n; i++) checkMcpToolInput(NAME, { signal: 'up', context: 'c' });
  const perCallMs = Number(process.hrtime.bigint() - start) / 1e6 / n;
  assert.ok(perCallMs < 1, `schema check took ${perCallMs.toFixed(4)}ms per call`);
});

function runHook(env, toolInput) {
  return spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ tool_name: NAME, tool_input: toolInput }),
    env: { ...process.env, THUMBGATE_FEEDBACK_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'tg-fb-')), ...env },
    encoding: 'utf8',
    timeout: 30000,
  });
}

test('hook warns by default and denies with [GATE:schema] in strict mode', () => {
  const warn = runHook({ THUMBGATE_STRICT_ENFORCEMENT: '' }, { signal: 'sideways' });
  assert.match(warn.stderr, /\[GATE:schema\]/);
  assert.doesNotMatch(warn.stdout, /"permissionDecision":\s*"deny"/);
  const strict = runHook({ THUMBGATE_STRICT_ENFORCEMENT: '1' }, { signal: 'sideways' });
  assert.match(strict.stdout, /\[GATE:schema\]/);
  assert.match(strict.stdout, /deny/);
});

test('caller-identity fields the server strips do not trip the schema layer', () => {
  const r = checkMcpToolInput('mcp__thumbgate__feedback_stats', { clientId: 'review-client' });
  assert.equal(r.valid, true, r.errors.join('; '));
});

test('another server schema: required means present, so empty string and null pass', () => {
  const cache = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cache-')), 'schemas.json');
  fs.writeFileSync(cache, JSON.stringify({ acme: { put: { type: 'object', required: ['value'], properties: { value: { type: ['string', 'null'] } } } } }));
  const env = { THUMBGATE_MCP_SCHEMA_CACHE: cache };
  assert.equal(checkMcpToolInput('mcp__acme__put', { value: '' }, env).valid, true);
  assert.equal(checkMcpToolInput('mcp__acme__put', { value: null }, env).valid, true);
  assert.equal(checkMcpToolInput('mcp__acme__put', {}, env).valid, false);
});

test('strict-mode schema denial is recorded in tool KPI telemetry', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-kpi-'));
  const res = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ tool_name: NAME, tool_input: { signal: 'sideways' } }),
    env: { ...process.env, THUMBGATE_FEEDBACK_DIR: dir, THUMBGATE_STRICT_ENFORCEMENT: '1' },
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.match(res.stdout, /\[GATE:schema\]/);
  const files = fs.readdirSync(dir).filter((f) => f.includes('tool-kpi'));
  assert.ok(files.length, 'tool-kpi log written');
  const log = fs.readFileSync(path.join(dir, files[0]), 'utf8');
  assert.match(log, /pretooluse-hook/);
  assert.match(log, /blocked/);
});
