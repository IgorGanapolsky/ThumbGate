'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const CLIENT = require.resolve('../scripts/llm-client');
const SCHEMA = {
  type: 'object',
  properties: { ok: { type: 'boolean' } },
  required: ['ok'],
  additionalProperties: false,
};
const reply = (stopReason, text) => ({ stop_reason: stopReason, content: [{ type: 'text', text }] });

// Load the client against a fake SDK that answers from a queue.
async function withFakeSdk(replies, run) {
  const sent = [];
  class FakeAnthropic {
    constructor() {
      this.messages = {
        create: async (body) => {
          sent.push(body);
          const next = replies.shift();
          if (next instanceof Error) throw next;
          return next;
        },
      };
    }
  }
  const originalLoad = Module._load;
  const originalKey = process.env.ANTHROPIC_API_KEY;
  Module._load = function load(request, ...rest) {
    return request === '@anthropic-ai/sdk' ? FakeAnthropic : originalLoad.call(this, request, ...rest);
  };
  process.env.ANTHROPIC_API_KEY = 'test-key';
  delete require.cache[CLIENT];
  try {
    await run(require(CLIENT), sent);
  } finally {
    Module._load = originalLoad;
    if (originalKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = originalKey;
    delete require.cache[CLIENT];
  }
}

test('a schema is sent as output_config.format next to effort', () => {
  const { buildClaudeRequest } = require(CLIENT);
  const request = buildClaudeRequest({ userPrompt: 'hi', schema: SCHEMA });
  assert.deepEqual(request.output_config, { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } });
  const old = buildClaudeRequest({ userPrompt: 'hi', schema: SCHEMA, model: 'claude-3-5-haiku-latest' });
  assert.equal(old.output_config, undefined);
});

test('forced tool_choice is downgraded on Claude 5.6', () => {
  const { buildClaudeRequest } = require(CLIENT);
  for (const model of ['claude-opus-5-6', 'claude-sonnet-5-6']) {
    const request = buildClaudeRequest({ userPrompt: 'hi', model, toolChoice: { type: 'any' } });
    assert.deepEqual(request.tool_choice, { type: 'auto' }, model);
  }
});

test('schema_enforcement_failed is discarded and resent once', async () => {
  await withFakeSdk([reply('schema_enforcement_failed', '{"ok":'), reply('end_turn', '{"ok":true}')], async (client, sent) => {
    assert.deepEqual(await client.callClaudeJson({ userPrompt: 'hi', schema: SCHEMA }), { ok: true });
    assert.equal(sent.length, 2);
  });
});

test('a second schema mismatch returns null even when the text parses', async () => {
  const bad = () => reply('schema_enforcement_failed', '{"nope":1}');
  await withFakeSdk([bad(), bad()], async (client, sent) => {
    const outcomes = [];
    const result = await client.callClaudeJson({
      userPrompt: 'hi', schema: SCHEMA, onTrace: (trace) => outcomes.push(trace.outcome),
    });
    assert.equal(result, null);
    assert.equal(sent.length, 2);
    assert.deepEqual(outcomes, ['schema_mismatch', 'schema_mismatch']);
  });
});

test('a rejected schema is dropped and the call still answers', async () => {
  const rejected = Object.assign(new Error('output_config.format: invalid schema'), { status: 400 });
  await withFakeSdk([rejected, reply('end_turn', '{"ok":true}')], async (client, sent) => {
    assert.deepEqual(await client.callClaudeJson({ userPrompt: 'hi', schema: SCHEMA }), { ok: true });
    assert.equal(sent[1].output_config.format, undefined);
    assert.equal(sent[1].output_config.effort, 'low');
  });
});

test('every ThumbGate schema stays inside the structured outputs rules', () => {
  const { objectSchema, ruleListSchema, ruleList } = require(CLIENT);
  const check = (node, path) => {
    for (const banned of ['minimum', 'maximum', 'minItems', 'maxItems', 'nullable']) {
      assert.equal(node[banned], undefined, `${path}.${banned}`);
    }
    if (node.type === 'object') {
      assert.equal(node.additionalProperties, false, path);
      assert.deepEqual(node.required, Object.keys(node.properties), path);
      for (const [key, child] of Object.entries(node.properties)) check(child, `${path}.${key}`);
    }
    if (node.type === 'array') check(node.items, `${path}[]`);
  };
  check(ruleListSchema('reasoning'), 'rules');
  check(objectSchema({ a: { type: 'string' } }), 'object');
  assert.deepEqual(ruleList([1]), [1]);
  assert.deepEqual(ruleList({ rules: [2] }), [2]);
  assert.equal(ruleList({}), null);
});
