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

const sampleQuestions = () => ({
  destructive: { type: 'noul', instructions: 'Is this command destructive?' },
});

const okFetch = (inputTokens = 1000) => {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        model: 'jev-1.16.0',
        answers: { destructive: { type: 'noul', noul: 0.92 } },
        usage: { input_tokens: inputTokens, output_tokens: 0 },
      }),
    };
  };
  return { impl, calls };
};

test('prepare pins LTSafe jev-1.16.0, rejects deprecated models, redacts secrets, and resolves US-only region', async () => {
  const j = await import(fn('lib/jev.mjs'));
  const ok = j.prepare({ state: 'curl -H "Authorization: Bearer ts_SECRETTOKEN1234567890" https://x', questions: sampleQuestions() });
  assert.equal(ok.body.model, 'jev-1.16.0');
  assert.equal(ok.endpoint.url, j.JEV_GLOBAL_URL);
  assert.doesNotMatch(JSON.stringify(ok.body), /SECRETTOKEN1234567890/);

  const us = j.prepare({ state: 'hi', questions: sampleQuestions(), region: 'us' });
  assert.equal(us.endpoint.url, j.JEV_US_ONLY_URL);
  assert.equal(us.endpoint.usOnly, true);
  assert.ok(us.reserve > ok.reserve * 0.1, 'US-only reserve includes +10% token multiplier');

  for (const bad of ['jev-1.13.0', 'jev-1.14.0', 'jev-latest', 'gpt-4o']) {
    assert.equal(j.prepare({ state: 'hi', model: bad, questions: sampleQuestions() }).status, 400, bad);
  }
  assert.equal(j.prepare({ state: '   ', questions: sampleQuestions() }).status, 400);
  assert.equal(j.prepare({ state: 'hi', questions: { bad: { type: 'chat', instructions: 'nope' } } }).status, 400);
  assert.equal(j.prepare({ state: 'x'.repeat(130_000), questions: sampleQuestions() }).status, 413);
});

test('thumbgate_tool_guard preset builds parallel noul/choice/score battery and never downgrades deterministic deny', async () => {
  const j = await import(fn('lib/jev.mjs'));
  const p = j.prepare({ state: 'git push --force origin main', preset: 'thumbgate_tool_guard' });
  assert.equal(p.body.model, 'jev-1.16.0');
  assert.equal(p.body.questions.destructive_irreversible.type, 'noul');
  assert.equal(p.body.questions.recommended_action.type, 'choice');
  assert.equal(p.body.questions.risk_severity.type, 'score');

  // Deterministic deny is immutable even if Jev says allow
  const keptDeny = j.mergeAdvisoryWithDeterministic('deny', {
    destructive_irreversible: { noul: 0.01 },
    recommended_action: { choice: 'allow', confidence: 0.99 },
  });
  assert.equal(keptDeny.verdict, 'deny');
  assert.equal(keptDeny.escalated, false);

  // Ambiguous allow escalates to ask on high-confidence hazard, capped at ask (human review)
  const escalated = j.mergeAdvisoryWithDeterministic('allow', {
    destructive_irreversible: { noul: 0.91 },
    recommended_action: { choice: 'deny', confidence: 0.95 },
  });
  assert.equal(escalated.verdict, 'ask');
  assert.equal(escalated.escalated, true);
});

test('systemOne settles spend ledger with actual input_tokens, enforces caps, and refunds 4xx rejections', async () => {
  const j = await import(fn('lib/jev.mjs'));
  const store = memStore();
  const { impl, calls } = okFetch(10_000);
  assert.equal((await j.systemOne({ state: 'hi', questions: sampleQuestions() }, { store, fetchImpl: impl })).status, 503);

  const out = await j.systemOne({ state: 'hi', questions: sampleQuestions() }, { key: 'ts_key', store, fetchImpl: impl });
  assert.equal(out.ok, true);
  assert.equal(calls[0].url, j.JEV_GLOBAL_URL);
  assert.equal(calls[0].init.headers.authorization, 'Bearer ts_key');
  assert.ok(Math.abs(out.ledger.total - j.costUsd(10_000)) < 1e-12);

  // 4xx rejection refunds the reservation completely
  const badRes = await j.systemOne(
    { state: 'hi', questions: sampleQuestions() },
    { key: 'ts_key', store, fetchImpl: async () => ({ ok: false, status: 400, text: async () => 'bad input ts_LEAK123456789012' }) }
  );
  assert.equal(badRes.ok, false);
  assert.equal(badRes.status, 400);
  assert.doesNotMatch(badRes.error, /LEAK123456789012/);
  assert.ok(Math.abs(badRes.ledger.total - j.costUsd(10_000)) < 1e-12);

  // Spend cap enforcement refuses before calling upstream
  const capped = await j.systemOne(
    { state: 'hi', questions: sampleQuestions() },
    { key: 'ts_key', store, env: { JEV_TOTAL_CAP_USD: '0.00001' }, fetchImpl: impl }
  );
  assert.equal(capped.ok, false);
  assert.equal(capped.status, 429);
  assert.equal(calls.length, 1);
});

test('HTTP handler enforces bearer auth and serves GET /hooks/jev/status', async () => {
  const mod = await import(fn('jev.mjs'));
  process.env.JEV_RELAY_TOKEN = 'jev-relay-secret';
  delete process.env.TYPESAFE_API_KEY;

  const unauth = await mod.default(new Request('https://x/hooks/jev/status', { method: 'GET' }));
  assert.equal(unauth.status, 401);

  const st = await mod.default(new Request('https://x/hooks/jev/status', {
    method: 'GET',
    headers: { authorization: 'Bearer jev-relay-secret' },
  }));
  assert.equal(st.status, 200);
  const body = await st.json();
  assert.equal(body.model, 'jev-1.16.0');
  assert.equal(body.ltsafeUntil, '2028-12-16');
  assert.equal(body.configured, false);

  const wrong = await mod.default(new Request('https://x/hooks/jev/wrong', {
    method: 'POST',
    headers: { authorization: 'Bearer jev-relay-secret' },
  }));
  assert.equal(wrong.status, 404);
});
