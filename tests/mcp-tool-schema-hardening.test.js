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
  // Helper functions such as buildExportDpoResponse(args) read arguments too; follow the calls.
  const helpers = {};
  for (const m of src.matchAll(/\nfunction (\w+)\((?:args|input|params)\b[^)]*\) \{\n([\s\S]*?)\n\}\n/g)) helpers[m[1]] = m[2];
  for (const part of src.split(/\n {4}case '/).slice(1)) {
    const name = part.slice(0, part.indexOf("'"));
    const tool = TOOLS.find((t) => t.name === name);
    if (!tool) continue;
    let body = part.split(/\n {4}case '/)[0];
    for (const [fn, fnBody] of Object.entries(helpers)) {
      if (new RegExp(`\\b${fn}\\((?:args|input)\\b`).test(body)) body += `\n${fnBody}`;
    }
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

test('a forged session handle on a tool without sessionId is still rejected by authorization', async () => {
  await assert.rejects(
    () => server.callTool('feedback_stats', { sessionId: 'mcp_h_forged.0000000000000000' }),
    (err) => !/contract violation/i.test(String(err.message)),
  );
});

test('tools that can reach the network advertise openWorldHint true', () => {
  for (const name of ['ask_nemotron', 'webhook_deliver']) {
    assert.equal(TOOLS.find((t) => t.name === name).annotations.openWorldHint, true, name);
  }
});

test('export_dpo_pairs and suggest_fix declare the arguments their helpers read', () => {
  const dpo = TOOLS.find((t) => t.name === 'export_dpo_pairs').inputSchema.properties;
  assert.ok(dpo.inputPath && dpo.outputPath && dpo.memoryLogPath);
  const fix = TOOLS.find((t) => t.name === 'suggest_fix').inputSchema.properties;
  assert.ok(fix.sourceCode && fix.visualFindings);
});
