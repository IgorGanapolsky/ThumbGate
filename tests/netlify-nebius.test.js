'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const fn = (f) => pathToFileURL(path.join(__dirname, '..', 'deploy', 'netlify', 'functions', f)).href;

function memStore() {
  const m = new Map();
  return {
    get: async (k) => (m.has(k) ? JSON.parse(m.get(k)) : null),
    setJSON: async (k, v) => { m.set(k, JSON.stringify(v)); },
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
  assert.equal(n.prepare(msg('x'.repeat(700000))).status, 413);
});

test('chat settles the ledger with real token counts and sends the key to Nebius only', async () => {
  const n = await import(fn('lib/nebius.mjs'));
  const store = memStore();
  const { impl, calls } = okFetch();
  const out = await n.chat(msg(), { key: 'k', store, fetchImpl: impl });
  assert.equal(out.ok, true);
  assert.equal(calls[0].url, n.NEBIUS_URL);
  assert.equal(calls[0].init.headers.authorization, 'Bearer k');
  const expected = n.costUsd(100, 50);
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
  const bad = async () => ({ ok: false, status: 500, text: async () => 'boom' });
  const failed = await n.chat(msg(), { key: 'k', store: failStore, fetchImpl: bad });
  assert.equal(failed.ok, false);
  assert.equal(failed.ledger.total, 0, 'a failed call costs nothing');
});

test('daily total resets on a new UTC day while the running total stays', async () => {
  const n = await import(fn('lib/nebius.mjs'));
  const store = memStore();
  const { impl } = okFetch();
  const d1 = Date.parse('2026-12-11T12:00:00Z');
  const a = await n.chat(msg(), { key: 'k', store, fetchImpl: impl, now: d1 });
  const b = await n.chat(msg(), { key: 'k', store, fetchImpl: impl, now: d1 + 86_400_000 });
  assert.ok(b.ledger.total > a.ledger.total);
  assert.ok(Math.abs(b.ledger.dayTotal - n.costUsd(100, 50)) < 1e-9);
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
