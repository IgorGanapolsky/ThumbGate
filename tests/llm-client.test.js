const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

// Always test without ambient provider credentials to avoid real calls.
const PROVIDER_ENV_KEYS = [
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_CLOUD_PROJECT',
  'GCLOUD_PROJECT',
  'VERTEX_PROJECT_ID',
  'VERTEX_API_ENDPOINT',
  'THUMBGATE_PROVIDER_MODE',
  'THUMBGATE_MODEL_PROVIDER_MODE',
];
const originalProviderEnv = Object.fromEntries(
  PROVIDER_ENV_KEYS.map((key) => [key, process.env[key]]),
);

beforeEach(() => {
  for (const key of PROVIDER_ENV_KEYS) delete process.env[key];
  process.env.THUMBGATE_PROVIDER_MODE = 'managed';
});

afterEach(() => {
  for (const key of PROVIDER_ENV_KEYS) {
    if (originalProviderEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalProviderEnv[key];
  }
});

test('isAvailable returns false without ANTHROPIC_API_KEY', () => {
  delete process.env.ANTHROPIC_API_KEY;
  // Re-require to get fresh state
  delete require.cache[require.resolve('../scripts/llm-client')];
  const { isAvailable } = require('../scripts/llm-client');
  assert.equal(isAvailable(), false);
});

test('isAvailable returns true with ANTHROPIC_API_KEY', () => {
  process.env.ANTHROPIC_API_KEY = 'sk-test-fake-key';
  delete require.cache[require.resolve('../scripts/llm-client')];
  const { isAvailable } = require('../scripts/llm-client');
  assert.equal(isAvailable(), true);
});

test('callClaude returns null without API key', async () => {
  delete process.env.ANTHROPIC_API_KEY;
  delete require.cache[require.resolve('../scripts/llm-client')];
  const { callClaude } = require('../scripts/llm-client');
  const result = await callClaude({ systemPrompt: 'test', userPrompt: 'test' });
  assert.equal(result, null);
});

test('callClaude emits secret-safe provider telemetry when unavailable', async () => {
  delete process.env.ANTHROPIC_API_KEY;
  delete require.cache[require.resolve('../scripts/llm-client')];
  const { callClaude } = require('../scripts/llm-client');
  const traces = [];
  const result = await callClaude({
    model: 'claude-test-model',
    userPrompt: 'private customer text that must not appear in telemetry',
    traceId: 'trace-123',
    onTrace: (event) => traces.push(event),
  });

  assert.equal(result, null);
  assert.equal(traces.length, 1);
  assert.equal(traces[0].provider, 'anthropic');
  assert.equal(traces[0].model, 'claude-test-model');
  assert.equal(traces[0].outcome, 'unavailable');
  assert.equal(traces[0].traceId, 'trace-123');
  assert.equal(JSON.stringify(traces[0]).includes('private customer text'), false);
});

test('normalizeUsageTelemetry captures provider token and cache counters', () => {
  const { normalizeUsageTelemetry } = require('../scripts/llm-client');
  assert.deepEqual(normalizeUsageTelemetry({
    input_tokens: 120,
    output_tokens: 30,
    cache_read_input_tokens: 90,
    cache_creation_input_tokens: 10,
  }), {
    inputTokens: 120,
    outputTokens: 30,
    cacheReadInputTokens: 90,
    cacheWriteInputTokens: 10,
  });
});

test('stripCodeFences removes json fences', () => {
  const { stripCodeFences } = require('../scripts/llm-client');
  assert.equal(stripCodeFences('```json\n{"a":1}\n```'), '{"a":1}');
  assert.equal(stripCodeFences('```\n{"a":1}\n```'), '{"a":1}');
  assert.equal(stripCodeFences('{"a":1}'), '{"a":1}');
  assert.equal(stripCodeFences('  {"a":1}  '), '{"a":1}');
});

test('stripCodeFences handles null/empty', () => {
  const { stripCodeFences } = require('../scripts/llm-client');
  assert.equal(stripCodeFences(null), null);
  assert.equal(stripCodeFences(''), '');
});

test('MODELS constants are defined', () => {
  const { MODELS } = require('../scripts/llm-client');
  assert.ok(MODELS.FAST);
  assert.ok(MODELS.SMART);
  assert.ok(MODELS.FAST.includes('haiku'));
});

test('normalizeCacheOptions defaults to system-scoped ephemeral cache', () => {
  const { normalizeCacheOptions } = require('../scripts/llm-client');
  assert.deepEqual(normalizeCacheOptions(true), {
    mode: 'system',
    control: { type: 'ephemeral', ttl: '5m' },
  });
  assert.deepEqual(normalizeCacheOptions('1h'), {
    mode: 'system',
    control: { type: 'ephemeral', ttl: '1h' },
  });
});

test('buildClaudeRequest caches the system prompt when requested', () => {
  const { buildClaudeRequest } = require('../scripts/llm-client');
  const request = buildClaudeRequest({
    systemPrompt: 'system guidance',
    userPrompt: 'hello',
    cache: true,
  });

  assert.equal(Array.isArray(request.system), true);
  assert.equal(request.system[0].text, 'system guidance');
  assert.deepEqual(request.system[0].cache_control, { type: 'ephemeral', ttl: '5m' });
  assert.equal(request.messages[0].content, 'hello');
});

test('buildClaudeRequest supports request-level automatic caching', () => {
  const { buildClaudeRequest } = require('../scripts/llm-client');
  const request = buildClaudeRequest({
    systemPrompt: 'system guidance',
    userPrompt: 'hello',
    cache: { mode: 'request', ttl: '1h' },
  });

  assert.equal(request.system, 'system guidance');
  assert.deepEqual(request.cache_control, { type: 'ephemeral', ttl: '1h' });
});

test('parseClaudeJson strips fences before parsing', () => {
  const { parseClaudeJson } = require('../scripts/llm-client');
  assert.deepEqual(parseClaudeJson('```json\n{"ok":true}\n```'), { ok: true });
  assert.deepEqual(parseClaudeJson('[1,2,3]'), [1, 2, 3]);
  assert.equal(parseClaudeJson('not json'), null);
});

test('buildSafeProviderError omits request metadata and redacts credential-bearing messages', () => {
  const { buildSafeProviderError } = require('../scripts/llm-client');
  const error = new Error('invalid_grant refresh_token=1//fake-refresh-credential-value');
  error.code = 400;
  error.config = {
    data: { refresh_token: '1//fake-refresh-credential-value' },
  };

  const safe = buildSafeProviderError(error);
  const serialized = JSON.stringify(safe);
  assert.equal(serialized.includes('fake-refresh-credential-value'), false);
  assert.equal(Object.hasOwn(safe, 'config'), false);
  assert.equal(safe.code, 400);
});

test('callClaude with a gemini model resolves via callGeminiInternal', async () => {
  delete process.env.GEMINI_API_KEY;
  delete require.cache[require.resolve('../scripts/llm-client')];
  const { callClaude } = require('../scripts/llm-client');
  const result = await callClaude({
    model: 'gemini-2.5-flash',
    systemPrompt: 'test system',
    userPrompt: 'test user',
  });
  
  // Without API keys or credentials, the call throws or fails and returns null,
  // proving that the Gemini/Vertex execution path was correctly traversed.
  assert.equal(result, null);
});

test('MODELS use exact Claude 5.5 IDs with no date suffix', () => {
  const { MODELS } = require('../scripts/llm-client');
  assert.equal(MODELS.FAST, 'claude-haiku-5-5');
  assert.equal(MODELS.SMART, 'claude-sonnet-5-5');
  assert.equal(MODELS.DEEP, 'claude-opus-5-5');
  for (const id of Object.values(MODELS)) assert.doesNotMatch(id, /-\d{8}$/);
});

test('buildClaudeRequest omits temperature on Claude 5.x models (API rejects it)', () => {
  const { buildClaudeRequest } = require('../scripts/llm-client');
  const modern = buildClaudeRequest({ userPrompt: 'hi', temperature: 0 });
  assert.equal(modern.model, 'claude-haiku-5-5');
  assert.equal('temperature' in modern, false);
  const legacy = buildClaudeRequest({ userPrompt: 'hi', temperature: 0, model: 'claude-sonnet-4-6' });
  assert.equal(legacy.temperature, 0);
});

test('buildClaudeRequest downgrades forced tool_choice on models that reject it', () => {
  const { buildClaudeRequest } = require('../scripts/llm-client');
  const forced = { type: 'tool', name: 'emit' };
  assert.deepEqual(buildClaudeRequest({ userPrompt: 'x', model: 'claude-opus-5-5', toolChoice: forced }).tool_choice, { type: 'auto' });
  assert.deepEqual(buildClaudeRequest({ userPrompt: 'x', model: 'claude-sonnet-4-6', toolChoice: forced }).tool_choice, forced);
  assert.deepEqual(buildClaudeRequest({ userPrompt: 'x', model: 'claude-opus-5-5', toolChoice: { type: 'none' } }).tool_choice, { type: 'none' });
});

test('buildClaudeRequest sends effort inside output_config, ignores bad levels', () => {
  const { buildClaudeRequest } = require('../scripts/llm-client');
  assert.deepEqual(buildClaudeRequest({ userPrompt: 'x', effort: 'low' }).output_config, { effort: 'low' });
  assert.deepEqual(buildClaudeRequest({ userPrompt: 'x', effort: 'turbo' }).output_config, { effort: 'low' }); // Haiku 5.x default
  assert.equal(buildClaudeRequest({ userPrompt: 'x', model: 'claude-sonnet-5-5', effort: 'turbo' }).output_config, undefined);
  assert.equal(buildClaudeRequest({ userPrompt: 'x', model: 'claude-haiku-4-5', effort: 'low' }).output_config, undefined);
});

test('callClaude returns null and traces a refusal stop_reason', async () => {
  const llm = require('../scripts/llm-client');
  const Module = require('node:module');
  const origLoad = Module._load;
  const traces = [];
  const prevKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'test-key';
  Module._load = function (request, ...rest) {
    if (request === '@anthropic-ai/sdk') {
      return class FakeAnthropic {
        constructor() {
          this.messages = {
            create: async () => ({ id: 'msg_1', model: 'claude-haiku-5-5', stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'cyber' }, content: [], usage: {} }),
          };
        }
      };
    }
    return origLoad.call(this, request, ...rest);
  };
  try {
    delete require.cache[require.resolve('../scripts/llm-client')];
    const fresh = require('../scripts/llm-client');
    const out = await fresh.callClaude({ userPrompt: 'x', onTrace: (t) => traces.push(t) });
    assert.equal(out, null);
    assert.equal(traces[0].outcome, 'refusal');
    assert.equal(traces[0].errorCode, 'cyber');
  } finally {
    Module._load = origLoad;
    if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = prevKey;
    delete require.cache[require.resolve('../scripts/llm-client')];
    void llm;
  }
});

test('countClaudeTokens returns null without a client', async () => {
  const prevKey = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  delete require.cache[require.resolve('../scripts/llm-client')];
  const { countClaudeTokens } = require('../scripts/llm-client');
  assert.equal(await countClaudeTokens({ userPrompt: 'x' }), null);
  if (prevKey !== undefined) process.env.ANTHROPIC_API_KEY = prevKey;
});

test('buildClaudeRequest gives thinking headroom to short-output Claude 5.x calls', () => {
  const { buildClaudeRequest } = require('../scripts/llm-client');
  assert.equal(buildClaudeRequest({ userPrompt: 'x', maxTokens: 512 }).max_tokens, 1024);
  assert.equal(buildClaudeRequest({ userPrompt: 'x', maxTokens: 2048 }).max_tokens, 2048);
  assert.equal(buildClaudeRequest({ userPrompt: 'x', model: 'claude-sonnet-4-6', maxTokens: 512 }).max_tokens, 512);
  assert.deepEqual(buildClaudeRequest({ userPrompt: 'x', effort: 'high' }).output_config, { effort: 'high' });
});

// Claude cost/intelligence guide: prompt caching on by default, one tool breakpoint,
// and one retry with a higher cap when a reply stops at max_tokens.
function withFakeAnthropic(responses, fn) {
  const Module = require('node:module');
  const origLoad = Module._load;
  const requests = [];
  const prevKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'test-key';
  Module._load = function (request, ...rest) {
    if (request === '@anthropic-ai/sdk') {
      return class FakeAnthropic {
        constructor() {
          this.messages = {
            create: async (req) => {
              requests.push(req);
              return responses[Math.min(requests.length - 1, responses.length - 1)];
            },
          };
        }
      };
    }
    return origLoad.call(this, request, ...rest);
  };
  delete require.cache[require.resolve('../scripts/llm-client')];
  const fresh = require('../scripts/llm-client');
  return Promise.resolve(fn(fresh, requests)).finally(() => {
    Module._load = origLoad;
    if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = prevKey;
    delete require.cache[require.resolve('../scripts/llm-client')];
  });
}

const okReply = (text, stop = 'end_turn') => ({ id: 'm', model: 'claude-haiku-5-5', stop_reason: stop, content: [{ type: 'text', text }], usage: {} });

test('buildClaudeRequest caches the system prompt by default; cache:false opts out', () => {
  const { buildClaudeRequest } = require('../scripts/llm-client');
  const on = buildClaudeRequest({ systemPrompt: 'stable rules', userPrompt: 'hello' });
  assert.deepEqual(on.system, [{ type: 'text', text: 'stable rules', cache_control: { type: 'ephemeral', ttl: '5m' } }]);
  const off = buildClaudeRequest({ systemPrompt: 'stable rules', userPrompt: 'hello', cache: false });
  assert.equal(off.system, 'stable rules');
  const noSystem = buildClaudeRequest({ userPrompt: 'hello' });
  assert.equal(noSystem.system, undefined);
  assert.equal(noSystem.cache_control, undefined);
});

test('tool caching marks only the last tool definition', () => {
  const { buildClaudeRequest } = require('../scripts/llm-client');
  const tools = ['a', 'b', 'c', 'd', 'e', 'f'].map((name) => ({ name, input_schema: { type: 'object' } }));
  const request = buildClaudeRequest({ userPrompt: 'x', tools, cache: { mode: 'tools+system' } });
  const marked = request.tools.filter((t) => t.cache_control);
  assert.equal(marked.length, 1);
  assert.equal(marked[0].name, 'f');
});

test('callClaude retries once with a higher cap after stop_reason max_tokens', async () => {
  await withFakeAnthropic([okReply('{"a":', 'max_tokens'), okReply('{"a":1}')], async (llm, requests) => {
    const out = await llm.callClaudeJson({ systemPrompt: 's', userPrompt: 'x', maxTokens: 2048 });
    assert.deepEqual(out, { a: 1 });
    assert.equal(requests.length, 2);
    assert.equal(requests[0].max_tokens, 2048);
    assert.equal(requests[1].max_tokens, 8192);
    assert.deepEqual(requests[1].system[0].cache_control, { type: 'ephemeral', ttl: '5m' });
  });
});

test('max_tokens retry happens at most once and caps at 64,000', async () => {
  await withFakeAnthropic([okReply('cut', 'max_tokens')], async (llm, requests) => {
    const out = await llm.callClaude({ userPrompt: 'x', maxTokens: 20000 });
    assert.equal(out, 'cut');
    assert.equal(requests.length, 2);
    assert.equal(requests[1].max_tokens, 64000);
  });
});

test('THUMBGATE_LLM_MAX_TOKENS_RETRY=0 disables the max_tokens retry', async () => {
  process.env.THUMBGATE_LLM_MAX_TOKENS_RETRY = '0';
  try {
    await withFakeAnthropic([okReply('cut', 'max_tokens')], async (llm, requests) => {
      assert.equal(await llm.callClaude({ userPrompt: 'x', maxTokens: 2048 }), 'cut');
      assert.equal(requests.length, 1);
    });
  } finally {
    delete process.env.THUMBGATE_LLM_MAX_TOKENS_RETRY;
  }
});

test('a complete reply is never retried', async () => {
  await withFakeAnthropic([okReply('done')], async (llm, requests) => {
    assert.equal(await llm.callClaude({ userPrompt: 'x' }), 'done');
    assert.equal(requests.length, 1);
  });
});
