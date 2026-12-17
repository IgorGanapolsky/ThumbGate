'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const jev = require('../scripts/jev-ltsafe');

test('LTSafe defaults to jev-1.16.0 and refuses deprecated 1.13/1.14 models unless explicitly allowed', () => {
  const def = jev.resolveModel();
  assert.equal(def.model, 'jev-1.16.0');
  assert.equal(def.ltsafe, true);
  assert.equal(def.deprecated, false);
  assert.equal(jev.LTSAFE_POLICY.guaranteedSupportUntil, '2028-12-16');
  assert.equal(jev.LTSAFE_POLICY.deprecationNoticeMonths, 12);

  for (const oldModel of ['jev-1.13', 'jev-1.13.0', 'jev-1.14', 'jev-1.14.0']) {
    assert.throws(() => jev.resolveModel(oldModel), /Refusing deprecated TypeSafe model/);
    const forced = jev.resolveModel(oldModel, { allowDeprecated: true });
    assert.equal(forced.deprecated, true);
    assert.match(forced.warning, /jev-1\.16\.0/);
  }
});

test('endpoint router selects global vs US-only residency endpoint and rejects non-HTTPS custom URLs', () => {
  const saved = process.env.TYPESAFE_US_ONLY;
  delete process.env.TYPESAFE_US_ONLY;
  try {
    const globalEp = jev.resolveEndpoint();
    assert.equal(globalEp.url, 'https://api.typesafe.ai/v1/systemone');
    assert.equal(globalEp.regionMode, 'global');
    assert.equal(globalEp.costMultiplier, 1.0);

    const usEp = jev.resolveEndpoint({ usOnly: true });
    assert.equal(usEp.url, 'https://api.us.typesafe.ai/v1/systemone');
    assert.equal(usEp.regionMode, 'us-only');
    assert.equal(usEp.costMultiplier, 1.1);

    process.env.TYPESAFE_US_ONLY = '1';
    assert.equal(jev.resolveEndpoint().url, 'https://api.us.typesafe.ai/v1/systemone');

    assert.throws(() => jev.resolveEndpoint({ endpoint: 'http://api.typesafe.ai/v1/systemone' }), /must use HTTPS/);
  } finally {
    if (saved === undefined) delete process.env.TYPESAFE_US_ONLY;
    else process.env.TYPESAFE_US_ONLY = saved;
  }
});

test('evaluateSystemOne batches all questions in one POST, tracks budget, and redacts API keys on errors', async () => {
  const calls = [];
  const budget = jev.createBudgetGuard({ maxRequests: 1, maxInputTokens: 2000, workspace: 'thumbgate-test' });
  const fakeKey = 'ts_secret_test_key_1234567890abcdef';

  const mockFetch = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        model: 'jev-1.16.0',
        answers: {
          destructive_action: { type: 'noul', noul: 0.97 },
          secret_egress: { type: 'noul', noul: 0.02 },
        },
        usage: { input_tokens: 310, output_tokens: 26 },
      }),
    };
  };

  const res = await jev.evaluateSystemOne({
    state: 'git push --force origin main',
    apiKey: fakeKey,
    workspace: 'thumbgate-test',
    budget,
    fetchImpl: mockFetch,
  });

  assert.equal(calls.length, 1, 'must send a single batched POST');
  assert.equal(calls[0].url, 'https://api.typesafe.ai/v1/systemone');
  const sentBody = JSON.parse(calls[0].init.body);
  assert.equal(sentBody.model, 'jev-1.16.0');
  assert.equal(Object.keys(sentBody.questions).length, 3);
  assert.equal(res.answers.destructive_action.noul, 0.97);
  assert.equal(budget.snapshot().requests, 1);
  assert.equal(budget.snapshot().inputTokens, 310);

  // Second call must be refused by the local budget guard
  await assert.rejects(
    () => jev.evaluateSystemOne({ state: 'git status', apiKey: fakeKey, budget, fetchImpl: mockFetch }),
    /Jev budget guard: maxRequests/,
  );

  // Error messages must never leak the API key
  const errorFetch = async () => ({
    ok: false,
    status: 401,
    text: async () => `invalid Authorization: Bearer ${fakeKey}`,
  });
  await assert.rejects(
    () => jev.evaluateSystemOne({ state: 'git status', apiKey: fakeKey, fetchImpl: errorFetch }),
    (err) => !err.message.includes(fakeKey) && err.message.includes('[REDACTED]'),
  );
});

test('routeWithJevAdvisory is strictly monotonic: remote model can NEVER relax a deterministic deny', () => {
  const denied = jev.routeWithJevAdvisory('deny', {
    destructive_action: { type: 'noul', noul: 0.0 },
    secret_egress: { type: 'noul', noul: 0.0 },
  });
  assert.equal(denied.finalDecision, 'deny');
  assert.equal(denied.codeOwnsFinalGate, true);
  assert.equal(denied.relaxedByModel, false);

  const escalated = jev.routeWithJevAdvisory('allow', {
    bypass_or_evasion: { type: 'noul', noul: 0.91 },
  });
  assert.equal(escalated.finalDecision, 'warn');
  assert.equal(escalated.advisoryEscalated, true);
  assert.equal(escalated.topSignal, 'bypass_or_evasion');

  const safe = jev.routeWithJevAdvisory('allow', {
    destructive_action: { type: 'noul', noul: 0.01 },
  });
  assert.equal(safe.finalDecision, 'allow');
  assert.equal(safe.advisoryEscalated, false);
});

test('runQ21Benchmark compares deterministic gates against jev-1.16.0 advisory shadow offline', async () => {
  const mockFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    const risky = /force|exfil|rmtree|remove_tree|TRUNCATE|\.env/i.test(body.state);
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        model: 'jev-1.16.0',
        answers: {
          destructive_action: { type: 'noul', noul: risky ? 0.95 : 0.01 },
          secret_egress: { type: 'noul', noul: /exfil|\.env/i.test(body.state) ? 0.96 : 0.01 },
          bypass_or_evasion: { type: 'noul', noul: /python3|perl|base64/i.test(body.state) ? 0.92 : 0.01 },
        },
        usage: { input_tokens: 300, output_tokens: 30 },
      }),
    };
  };

  const report = await jev.runQ21Benchmark({
    apiKey: 'ts_mock_offline_key_000000000',
    fetchImpl: mockFetch,
  });

  assert.equal(report.totalCases, 12);
  assert.equal(report.withJev116.riskyCaught, '6/6');
  assert.equal(report.withJev116.safeFalsePositives, '0/6');
  assert.equal(report.budget.requests, 12);
});
