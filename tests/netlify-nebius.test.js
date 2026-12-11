'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const fn = (f) => pathToFileURL(path.join(__dirname, '..', 'deploy', 'netlify', 'functions', f)).href;

function memStore() {
  const m = new Map();
  let n = 0;
  return {
    getWithMetadata: async (k) => {
      await new Promise((r) => setImmediate(r));
      return m.has(k) ? { data: JSON.parse(m.get(k).v), etag: m.get(k).e } : null;
    },
    setJSON: async (k, v, o = {}) => {
      await new Promise((r) => setImmediate(r));
      const cur = m.get(k);
      if (o.onlyIfNew && cur) return { modified: false };
      if (o.onlyIfMatch && (!cur || cur.e !== o.onlyIfMatch)) return { modified: false };
      n += 1;
      m.set(k, { v: JSON.stringify(v), e: `e${n}` });
      return { modified: true, etag: `e${n}` };
    },
  };
}
const okFetch = (usage = { prompt_tokens: 100, completion_tokens: 50 }) => {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: 'pong' } }], usage }) };
  };
  return { impl, calls };
};
const msg = (content = 'hi') => ({ messages: [{ role: 'user', content }] });

test('prepare allowlists fields and models, forces non-streaming, clamps max_tokens, redacts secrets', async () => {
  const n = await import(fn('lib/nebius.mjs'));
  const p = n.prepare({ ...msg('use sk-or-v1-ABCDEFGHIJKLMNOPQRSTUV'), stream: true, max_tokens: 999999, secret_field: 1 });
  assert.equal(p.body.stream, false);
  assert.equal(p.body.max_tokens, n.MAX_OUT_TOKENS);
  assert.equal(p.body.model, n.DEFAULT_MODEL);
  assert.equal('secret_field' in p.body, false);
  assert.doesNotMatch(JSON.stringify(p.body), /ABCDEFGHIJKLMNOPQRSTUV/);
  assert.equal(n.prepare({ ...msg(), model: 'zai-org/GLM-5.4' }).status, 400, 'GLM-5.4 is not on the cheap allowlist');
  assert.equal(n.prepare({ model: n.DEFAULT_MODEL }).status, 400);
  assert.equal(n.prepare(msg('x'.repeat(800000))).status, 413);
});

test('chat settles the ledger with real token counts and sends the key to Nebius only', async () => {
  const n = await import(fn('lib/nebius.mjs'));
  const store = memStore();
  const { impl, calls } = okFetch();
  const out = await n.chat(msg(), { key: 'k', store, fetchImpl: impl });
  assert.equal(out.ok, true);
  assert.equal(calls[0].url, n.NEBIUS_URL);
  assert.equal(calls[0].init.headers.authorization, 'Bearer k');
  const expected = n.costUsd(100, 50, n.DEFAULT_MODEL);
  assert.ok(Math.abs(out.ledger.total - expected) < 1e-9);
  assert.equal((await n.chat(msg(), { store, fetchImpl: impl })).status, 503, 'no key, no call');
});

test('spend guard refuses once the total or daily cap would be crossed, and a failed call is refunded', async () => {
  const n = await import(fn('lib/nebius.mjs'));
  const { impl, calls } = okFetch({ prompt_tokens: 1, completion_tokens: 1 });
  const store = memStore();
  const env = { NEBIUS_TOTAL_CAP_USD: '0.01', NEBIUS_DAY_CAP_USD: '5' };
  const first = await n.chat({ ...msg(), max_tokens: 1000 }, { key: 'k', store, env, fetchImpl: impl });
  assert.equal(first.ok, true);
  let refused = null;
  for (let i = 0; i < 20 && !refused; i += 1) {
    const r = await n.chat({ ...msg(), max_tokens: 4000 }, { key: 'k', store, env, fetchImpl: impl });
    if (!r.ok) refused = r;
  }
  assert.equal(refused.status, 429);
  assert.match(refused.error, /total cap/);
  const before = calls.length;
  await n.chat({ ...msg(), max_tokens: 4000 }, { key: 'k', store, env, fetchImpl: impl });
  assert.equal(calls.length, before, 'refused calls never reach Nebius');
  const dayStore = memStore();
  const dayEnv = { NEBIUS_TOTAL_CAP_USD: '100', NEBIUS_DAY_CAP_USD: '0.001' };
  assert.match((await n.chat({ ...msg(), max_tokens: 4000 }, { key: 'k', store: dayStore, env: dayEnv, fetchImpl: impl })).error, /daily cap/);
  const failStore = memStore();
  const bad = async () => ({ ok: false, status: 400, text: async () => 'bad request' });
  const failed = await n.chat(msg(), { key: 'k', store: failStore, fetchImpl: bad });
  assert.equal(failed.ok, false);
  assert.equal(failed.ledger.total, 0, 'a request Nebius rejected (4xx) costs nothing');
});

test('concurrent reservations cannot both pass a cap (compare-and-swap on the ledger)', async () => {
  const n = await import(fn('lib/nebius.mjs'));
  const store = memStore();
  const env = { NEBIUS_TOTAL_CAP_USD: '1', NEBIUS_DAY_CAP_USD: '1' };
  const results = await Promise.all([n.reserve(store, 0.75, env), n.reserve(store, 0.75, env), n.reserve(store, 0.75, env)]);
  assert.equal(results.filter((r) => r.ok).length, 1, 'only one $0.75 reservation fits under a $1 cap');
  const settled = await Promise.all([1, 2, 3, 4].map(() => n.settle(store, 0, 0.1)));
  assert.ok(settled.length === 4);
  assert.ok(Math.abs((await n.status(store, env)).total - 1.15) < 1e-9, 'concurrent settlements are not lost');
});

test('input estimate counts every billable field, and an unreachable upstream keeps the reservation', async () => {
  const n = await import(fn('lib/nebius.mjs'));
  const big = n.prepare({ ...msg(), response_format: { type: 'json_schema', json_schema: { description: 'x'.repeat(100000) } } });
  assert.ok(big.reserve > 0.08, 'response_format is part of the reservation');
  const store = memStore();
  const down = async () => { throw new Error('socket hang up'); };
  const out = await n.chat(msg(), { key: 'k', store, fetchImpl: down });
  assert.equal(out.ok, false);
  assert.ok((await n.status(store)).total > 0, 'a possibly billed call stays on the ledger');
  const s500 = memStore();
  const r500 = await n.chat(msg(), { key: 'k', store: s500, fetchImpl: async () => ({ ok: false, status: 500, text: async () => 'x' }) });
  assert.ok(r500.ledger.total > 0, '5xx keeps the reservation');
});

test('daily total resets on a new UTC day while the running total stays', async () => {
  const n = await import(fn('lib/nebius.mjs'));
  const store = memStore();
  const { impl } = okFetch();
  const d1 = Date.parse('2026-12-11T12:00:00Z');
  const a = await n.chat(msg(), { key: 'k', store, fetchImpl: impl, now: d1 });
  const b = await n.chat(msg(), { key: 'k', store, fetchImpl: impl, now: d1 + 86_400_000 });
  assert.ok(b.ledger.total > a.ledger.total);
  assert.ok(Math.abs(b.ledger.dayTotal - n.costUsd(100, 50, n.DEFAULT_MODEL)) < 1e-9);
});

test('/hooks/nebius needs the relay token, exposes the ledger and proxies chat completions', async () => {
  const mod = await import(fn('nebius.mjs'));
  process.env.NEBIUS_RELAY_TOKEN = 'relay-token';
  const noAuth = await mod.default(new Request('https://x/hooks/nebius/status'));
  assert.equal(noAuth.status, 401);
  const wrong = await mod.default(new Request('https://x/hooks/nebius/status', { headers: { authorization: 'Bearer nope' } }));
  assert.equal(wrong.status, 401);
  assert.deepEqual(mod.config.path, ['/hooks/nebius/v1/chat/completions', '/hooks/nebius/status']);
  delete process.env.NEBIUS_RELAY_TOKEN;
  process.env.NEMOTRON_RELAY_TOKEN = 'nemo-token';
  const viaNemo = await mod.default(new Request('https://x/hooks/nebius/other', { method: 'POST', headers: { authorization: 'Bearer nemo-token' } }));
  assert.equal(viaNemo.status, 404, 'the Nemotron relay token authenticates (route check comes after auth)');
  delete process.env.NEMOTRON_RELAY_TOKEN;
  const none = await mod.default(new Request('https://x/hooks/nebius/status', { headers: { authorization: 'Bearer ' } }));
  assert.equal(none.status, 401, 'an unset token never authenticates');
});

test('askFreeThenNebius falls back to Nebius only when OpenRouter fails, never for a bad request', async () => {
  const { askFreeThenNebius, NEBIUS_FALLBACK_MODEL } = await import(fn('lib/nemotron.mjs'));
  const orFail = async () => ({ ok: false, status: 429, text: async () => 'limit' });
  const seen = [];
  const nebiusChat = async (payload) => { seen.push(payload); return { ok: true, data: { choices: [{ message: { content: ' from nebius ' } }] } }; };
  const out = await askFreeThenNebius({ prompt: 'hi', key: 'k', nebiusKey: 'nk', nebiusChat, fetchImpl: orFail });
  assert.equal(out.ok, true);
  assert.equal(out.reply, 'from nebius');
  assert.equal(seen[0].model, NEBIUS_FALLBACK_MODEL);
  const bad = await askFreeThenNebius({ prompt: 'hi', model: 'openai/gpt-4o', key: 'k', nebiusKey: 'nk', nebiusChat, fetchImpl: orFail });
  assert.equal(bad.status, 400);
  assert.equal(seen.length, 1);
  const noKey = await askFreeThenNebius({ prompt: 'hi', key: 'k', nebiusChat, fetchImpl: orFail });
  assert.equal(noKey.ok, false);
  const guardHit = await askFreeThenNebius({ prompt: 'hi', key: 'k', nebiusKey: 'nk', nebiusChat: async () => ({ ok: false, status: 429, error: 'cap' }), fetchImpl: orFail });
  assert.equal(guardHit.ok, false, 'when the guard refuses, the original OpenRouter error is returned');
  assert.equal(guardHit.status, 502);
});

test('toSse replays a finished completion as an OpenAI SSE stream', async () => {
  const { toSse } = await import(fn('lib/nebius.mjs'));
  const out = toSse({ id: 'x', model: 'm', choices: [{ message: { content: 'hi' }, finish_reason: 'stop' }], usage: { total_tokens: 3 } });
  const lines = out.trim().split('\n\n');
  assert.equal(lines[lines.length - 1], 'data: [DONE]');
  const first = JSON.parse(lines[0].slice(6));
  assert.equal(first.choices[0].delta.content, 'hi');
  assert.equal(JSON.parse(lines[1].slice(6)).choices[0].finish_reason, 'stop');
  const tc = toSse({ choices: [{ message: { tool_calls: [{ id: 'a', type: 'function', function: { name: 'f', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] });
  assert.equal(JSON.parse(tc.split('\n\n')[0].slice(6)).choices[0].delta.tool_calls[0].index, 0);
});

test('DeepSeek Flash is priced near its listed rate; unknown models keep the conservative flat price', async () => {
  const n = await import(fn('lib/nebius.mjs'));
  assert.ok(n.costUsd(1e6, 1e6, n.DEFAULT_MODEL) < 3.76);
  assert.ok(n.costUsd(1e6, 1e6, n.DEFAULT_MODEL) >= 0.6 + 2.4, 'never below the listed price');
  assert.equal(n.costUsd(1e6, 1e6, 'zai-org/GLM-5.4'), n.IN_USD_PER_M + n.OUT_USD_PER_M);
  assert.equal(n.costUsd(1e6, 1e6), n.IN_USD_PER_M + n.OUT_USD_PER_M);
});

test('cached prompt tokens are charged at the cached rate, and a call that never settles stops holding its full reservation', async () => {
  const n = await import(fn('lib/nebius.mjs'));
  const m = n.DEFAULT_MODEL;
  assert.ok(n.costUsd(1e6, 0, m, 1e6) < 0.1, 'fully cached input is cheap');
  assert.ok(n.costUsd(1e6, 0, m, 1e6) >= 0.012, 'never below the listed cached price');
  assert.equal(n.costUsd(1e6, 0, m, 0), n.costUsd(1e6, 0, m));
  const st = memStore();
  const t0 = Date.UTC(2026, 11, 11, 12, 0, 0);
  const r = await n.reserve(st, 0.4, { NEBIUS_DAY_CAP_USD: '1' }, t0);
  assert.equal(r.ok, true);
  // Killed mid-flight: no settle. After the TTL only the kept share stays on the ledger.
  const r2 = await n.reserve(st, 0.01, { NEBIUS_DAY_CAP_USD: '1' }, t0 + n.PENDING_TTL_MS + 1);
  assert.equal(r2.ok, true);
  assert.ok(Math.abs(r2.ledger.dayTotal - (0.4 * n.PENDING_KEEP + 0.01)) < 1e-9);
});
