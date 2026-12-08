'use strict';

// Fails when an advertised MCP tool lacks the hardening the MCP spec recommends:
// closed inputSchema, described properties, accurate required, title, the four
// annotation hints, and an outputSchema backed by structuredContent.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { TOOLS } = require('../scripts/tool-registry');
const server = require('../adapters/mcp/server-stdio');

const NAME_RE = /^[A-Za-z0-9_.-]{1,128}$/;

function forEachTool(check) {
  const problems = [];
  for (const tool of TOOLS) {
    const msg = check(tool);
    if (msg) problems.push(`${tool.name}: ${msg}`);
  }
  assert.deepEqual(problems, [], problems.join('\n'));
}

test('tool names follow the spec character rules and are unique', () => {
  forEachTool((t) => (NAME_RE.test(t.name) ? null : 'invalid name'));
  assert.equal(new Set(TOOLS.map((t) => t.name)).size, TOOLS.length);
});

test('every tool has title and description', () => {
  forEachTool((t) => (!t.title ? 'missing title' : !t.description || t.description.length < 20 ? 'missing description' : null));
});

test('inputSchema is a closed object with described properties and accurate required', () => {
  forEachTool((t) => {
    const s = t.inputSchema;
    if (!s || s.type !== 'object') return 'inputSchema must be type object';
    if (s.additionalProperties !== false) return 'inputSchema.additionalProperties must be false';
    const props = s.properties || {};
    const undescribed = Object.keys(props).filter((k) => !props[k].description);
    if (undescribed.length) return `properties without description: ${undescribed.join(', ')}`;
    const badReq = (s.required || []).filter((r) => !(r in props));
    if (badReq.length) return `required names not in properties: ${badReq.join(', ')}`;
    return null;
  });
});

test('every tool carries all four annotation hints, consistently', () => {
  forEachTool((t) => {
    const a = t.annotations || {};
    for (const key of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']) {
      if (typeof a[key] !== 'boolean') return `annotations.${key} must be a boolean`;
    }
    if (a.readOnlyHint && a.destructiveHint) return 'readOnlyHint tool cannot be destructive';
    return null;
  });
});

test('every tool declares an object outputSchema', () => {
  forEachTool((t) => (t.outputSchema && t.outputSchema.type === 'object' ? null : 'missing object outputSchema'));
});

test('handlers only read arguments their inputSchema declares', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'adapters', 'mcp', 'server-stdio.js'), 'utf8');
  const problems = [];
  for (const part of src.split(/\n {4}case '/).slice(1)) {
    const name = part.slice(0, part.indexOf("'"));
    const tool = TOOLS.find((t) => t.name === name);
    if (!tool) continue;
    const body = part.split(/\n {4}case '/)[0];
    for (const m of body.matchAll(/args\.(\w+)/g)) {
      if (!(m[1] in tool.inputSchema.properties)) problems.push(`${name}.${m[1]}`);
    }
  }
  assert.deepEqual([...new Set(problems)], [], 'closed schemas would reject these arguments');
});

test('callTool rejects undeclared arguments and returns structuredContent for read-only tools', async () => {
  await assert.rejects(() => server.callTool('feedback_stats', { bogus: 1 }), /contract violation/i);
  const result = await server.callTool('feedback_stats', {});
  assert.ok(result.structuredContent && typeof result.structuredContent === 'object' && !Array.isArray(result.structuredContent));
  assert.equal(result.content[0].type, 'text');
});

test('ensureStructuredContent wraps text-only and list results into objects', () => {
  const def = { outputSchema: { type: 'object' } };
  const { ensureStructuredContent } = server.__test__ || {};
  assert.equal(typeof ensureStructuredContent, 'function');
  if (!ensureStructuredContent) return;
  assert.deepEqual(ensureStructuredContent(def, { content: [{ type: 'text', text: 'hi' }] }).structuredContent, { text: 'hi' });
  assert.deepEqual(ensureStructuredContent(def, { content: [{ type: 'text', text: '[1]' }] }).structuredContent, { results: [1] });
});

// Tool poisoning hygiene: descriptions and schema text are injected into the
// model's context on tools/list, so ThumbGate's own must never read like
// instructions aimed at the model.
test('advertised tool text has no instruction-like or hidden content', () => {
  const INJECTION = [
    /ignore (?:all |any )?(?:previous|prior|above) (?:instructions|rules)/i,
    /do not (?:tell|inform|mention to) the user/i,
    /<\s*important\s*>/i,
    /system prompt/i,
    /before (?:calling|using) any other tool/i,
    /[​-‏⁠‪-‮\u{e0000}-\u{e007f}]/u,
  ];
  forEachTool((t) => {
    const text = JSON.stringify([t.description, t.inputSchema, t.outputSchema, t.title]);
    const hit = INJECTION.find((re) => re.test(text));
    return hit ? `suspicious tool text matches ${hit}` : null;
  });
});
