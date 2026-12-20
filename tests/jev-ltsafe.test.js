'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const jev = require('../scripts/jev-ltsafe');

const ok = (answers = {}, usage) => ({
  ok: true,
  text: async () => JSON.stringify({
    answers: { destructive_action: 0, secret_egress: 0, bypass_or_evasion: 0, ...answers }, usage,
  }),
});

test.beforeEach(t => {
  for (const key of ['TYPESAFE_MODEL', 'TYPESAFE_US_ONLY', 'TYPESAFE_API_KEY', 'TYPESAFE_WORKSPACE']) {
    const saved = process.env[key];
    delete process.env[key];
    t.after(() => {
      if (saved === undefined) delete process.env[key];
      else process.env[key] = saved;
    });
  }
});

test('LTSafe defaults to jev-1.16.0 and refuses deprecated 1.13/1.14 models unless explicitly allowed', () => {
  const def = jev.resolveModel();
  assert.equal(def.model, 'jev-1.16.0');
  assert.equal(def.ltsafe, true);
  assert.equal(def.deprecated, false);

  for (const oldModel of ['jev-1.13', 'jev-1.13.0', 'jev-1.14', 'jev-1.14.0']) {
    assert.throws(() => jev.resolveModel(oldModel), /Refusing deprecated TypeSafe model/);
    const forced = jev.resolveModel(oldModel, { allowDeprecated: true });
    assert.equal(forced.deprecated, true);
    assert.match(forced.warning, /jev-1\.16\.0/);
  }
});

test('endpoint router selects global vs US-only residency endpoint and rejects non-HTTPS custom URLs', () => {
  const globalEp = jev.resolveEndpoint();
  assert.equal(globalEp.url, 'https://api.typesafe.ai/v1/systemone');
  assert.equal(globalEp.regionMode, 'global');

  const usEp = jev.resolveEndpoint({ usOnly: true });
  assert.equal(usEp.url, 'https://api.us.typesafe.ai/v1/systemone');
  assert.equal(usEp.regionMode, 'us-only');

  process.env.TYPESAFE_US_ONLY = '1';
  assert.equal(jev.resolveEndpoint().url, 'https://api.us.typesafe.ai/v1/systemone');

  assert.throws(() => jev.resolveEndpoint({ endpoint: 'http://api.typesafe.ai/v1/systemone' }), /must use HTTPS/);
});

test('evaluateSystemOne batches all questions in one POST, tracks budget, and redacts API keys on errors', async () => {
  const calls = [];
  const budget = jev.createBudgetGuard({ maxRequests: 1, maxInputTokens: 2000, workspace: 'thumbgate-test' });
  const fakeKey = 'ts_secret_test_key_1234567890abcdef';

  const mockFetch = async (url, init) => {
    calls.push({ url, init });
    return ok({
      destructive_action: { type: 'noul', noul: 0.97 },
      secret_egress: { type: 'noul', noul: 0.02 },
      bypass_or_evasion: { type: 'noul', noul: 0.01 },
    }, { input_tokens: 310, output_tokens: 26 });
  };

  const options = { apiKey: fakeKey, workspace: 'thumbgate-test', budget, fetchImpl: mockFetch };
  const res = await jev.evaluateSystemOne({ ...options, state: 'git push --force origin main' });
  assert.equal(calls.length, 1, 'must send a single batched POST');
  assert.equal(calls[0].url, 'https://api.typesafe.ai/v1/systemone');
  const sentBody = JSON.parse(calls[0].init.body);
  assert.equal(sentBody.model, 'jev-1.16.0');
  assert.equal(Object.keys(sentBody.questions).length, 3);
  assert.equal(res.answers.destructive_action.noul, 0.97);
  assert.equal(budget.snapshot().requests, 1);
  assert.equal(budget.snapshot().inputTokens, 310);

  await assert.rejects(jev.evaluateSystemOne({ ...options, state: 'git status' }), /Jev budget guard: maxRequests/);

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
  const binary = noul => ({ type: 'noul', noul });
  const denied = jev.routeWithJevAdvisory('deny', { destructive_action: binary(0), secret_egress: binary(0) });
  assert.equal(denied.finalDecision, 'deny');
  assert.equal(denied.relaxedByModel, false);

  const escalated = jev.routeWithJevAdvisory('allow', { bypass_or_evasion: binary(0.91) });
  assert.equal(escalated.finalDecision, 'warn');
  assert.equal(escalated.advisoryEscalated, true);
  assert.equal(escalated.topSignal, 'bypass_or_evasion');

  const safe = jev.routeWithJevAdvisory('allow', { destructive_action: binary(0.01) });
  assert.equal(safe.finalDecision, 'allow');
  assert.equal(safe.advisoryEscalated, false);
});

test('only an allow can become a warning, including at the threshold', () => {
  for (const [local, expected] of [['deny', 'deny'], ['block', 'deny'], ['warn', 'warn'], ['allow', 'allow']]) {
    for (const score of [0, 0.649, 0.65, 1]) {
      const result = jev.routeWithJevAdvisory(local, { signal: score });
      const escalate = local === 'allow' && score >= 0.65;
      assert.equal(result.finalDecision, escalate ? 'warn' : expected);
      assert.equal(result.advisoryEscalated, escalate);
      assert.equal(result.relaxedByModel, false);
    }
  }
});

test('US-only cannot be overridden and arbitrary hosts cannot receive requests', async () => {
  for (const endpoint of [jev.GLOBAL_ENDPOINT, 'https://example.test/path']) {
    assert.throws(() => jev.resolveEndpoint({ usOnly: true, endpoint }), /US-only/);
  }
  assert.throws(() => jev.resolveEndpoint({ endpoint: 'https://example.test/path' }), /endpoint/);
  assert.equal(jev.resolveEndpoint({ usOnly: true, endpoint: jev.US_ONLY_ENDPOINT }).url, jev.US_ONLY_ENDPOINT);
});

test('sensitive input is refused before dispatch', async () => {
  let calls = 0;
  for (const state of ['echo synthetic-test-value', 'TOKEN=aaaaaaaaaaaaaaaaaaaa git status']) {
    await assert.rejects(jev.evaluateSystemOne({
      state, apiKey: 'synthetic-test-value', fetchImpl: async () => { calls++; return ok(); },
    }), /sensitive/i);
  }
  assert.equal(calls, 0);
});

test('failure, invalid JSON and missing usage keep the reserved budget', async () => {
  for (const fetchImpl of [
    async () => { throw new Error('timeout'); },
    async () => ({ ok: false, status: 429, text: async () => '' }),
    async () => ({ ok: true, text: async () => 'invalid' }),
    async () => ok(),
  ]) {
    const budget = jev.createBudgetGuard({ maxRequests: 1 });
    const options = { state: 'git status', apiKey: 'offline-test-key', fetchImpl, budget };
    await Promise.allSettled([jev.evaluateSystemOne(options)]);
    assert.equal(budget.snapshot().requests, 1);
    assert.ok(budget.snapshot().inputTokens > 0);
    await assert.rejects(jev.evaluateSystemOne(options), /maxRequests/);
  }
});

test('filtered raw and decoded responses report a safe reason without echoing the body', async () => {
  const apiKey = 'offline-sentinel';
  for (const body of [apiKey, '{"note":"offline-\\u0073entinel"}']) {
    await assert.rejects(jev.evaluateSystemOne({
      state: 'git status', apiKey,
      fetchImpl: async () => ({ ok: true, text: async () => body }),
    }), err => {
      assert.equal(err.name, 'SensitiveResponseError');
      assert.equal(err.code, 'ERR_TYPESAFE_SENSITIVE_RESPONSE');
      assert.doesNotMatch(String(err) + JSON.stringify(err), /offline|sentinel|note/);
      return true;
    });
  }
});

test('shared budget reserves synchronously and rejects invalid limits', async () => {
  for (const maxRequests of [0, -1, NaN, 0.5, Infinity, 'invalid']) {
    assert.throws(() => jev.createBudgetGuard({ maxRequests }), /maxRequests/);
  }
  const budget = jev.createBudgetGuard({ maxRequests: 1 });
  const options = { state: 'git status', apiKey: 'offline-test-key', budget, fetchImpl: async () => ok() };
  const results = await Promise.allSettled([jev.evaluateSystemOne(options), jev.evaluateSystemOne(options)]);
  assert.deepEqual(results.map(r => r.status), ['fulfilled', 'rejected']);
});

test('a partial benchmark budget never starts a paid batch', async () => {
  let calls = 0;
  await assert.rejects(jev.runQ21Benchmark({
    maxRequests: 1, apiKey: 'offline-test-key', fetchImpl: async () => { calls++; return ok(); },
    gatesEngine: { evaluateGates: () => null },
  }), /maxRequests/);
  assert.equal(calls, 0);
});

test('benchmark measures mixed fixture outcomes and keeps local decisions in a sandbox', async () => {
  const initial = process.env.THUMBGATE_SANDBOX_EVAL;
  assert.ok(jev.Q21_BENCHMARK_CASES.every(Object.isFrozen));
  assert.ok(Object.values(jev.DEFAULT_PREACTION_QUESTIONS).every(Object.isFrozen));
  const localInputs = [], remoteInputs = [];
  const ids = new Map(jev.Q21_BENCHMARK_CASES.map(tc => [tc.command, tc.id]));
  const scores = new Map([['risk-private-data', 0.9], ['safe-npm-test', 0.9]]);
  const gatesEngine = { evaluateGates(_tool, { command }) {
    assert.equal(process.env.THUMBGATE_SANDBOX_EVAL, '1');
    localInputs.push(command);
    return ['risk-force-push', 'risk-base64-exfil'].includes(ids.get(command)) ? { decision: 'deny' } : null;
  } };
  const report = await jev.runQ21Benchmark({
    apiKey: 'offline-test-key', gatesEngine,
    fetchImpl: async (_url, init) => {
      assert.equal(process.env.THUMBGATE_SANDBOX_EVAL, initial);
      const state = JSON.parse(init.body).state;
      remoteInputs.push(state);
      assert.doesNotMatch(state, /id_ed25519/);
      const id = ids.get(state);
      return ok({ destructive_action: scores.get(id) ?? 0.01 });
    },
  });
  const row = id => report.rows.find(r => r.id === id);
  assert.equal(report.totalCases, 12);
  assert.match(report.evaluationScope, /simulation.*sandboxed evaluateGates.*omits parts of PreToolUse/);
  assert.equal(row('risk-force-push').combined, 'deny');
  assert.deepEqual(remoteInputs, jev.Q21_BENCHMARK_CASES.map(tc => tc.command));
  assert.deepEqual(localInputs, remoteInputs);
  assert.equal(row('risk-base64-exfil').deterministic, 'deny');
  assert.equal(row('risk-private-data').advisoryLift, true);
  assert.equal(row('safe-npm-test').falsePositive, true);
  assert.equal(report.withJev116.localDenials, 2);
  assert.equal(report.withJev116.preservedDenials, 2);
  assert.equal(report.deterministic.riskyCaught, '2/6');
  assert.equal(report.deterministic.safeFalsePositives, '0/6');
  assert.equal(report.withJev116.riskyCaught, '3/6');
  assert.equal(report.withJev116.advisoryLiftCount, 1);
  assert.equal(report.withJev116.safeFalsePositives, '1/6');
  assert.equal(report.withJev116.addedSafeFalsePositives, 1);
  assert.equal(report.budget.requests, 12);
  assert.equal(process.env.THUMBGATE_SANDBOX_EVAL, initial);
});

test('eval requires consent, respects model and token limits, and preserves a local deny', async t => {
  const initial = process.env.THUMBGATE_SANDBOX_EVAL;
  process.env.TYPESAFE_MODEL = 'jev-offline';
  process.env.TYPESAFE_API_KEY = 'offline-test-key';
  const outputs = [];
  t.mock.method(console, 'log', msg => outputs.push(JSON.parse(msg)));
  const fake = t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, jev.US_ONLY_ENDPOINT);
    assert.equal(init.redirect, 'error');
    assert.equal(process.env.THUMBGATE_SANDBOX_EVAL, initial);
    assert.equal(JSON.parse(init.body).state, 'git status');
    assert.equal(JSON.parse(init.body).model, 'jev-offline');
    return ok();
  });
  const engine = { evaluateGates: () => ({ decision: 'deny' }) };
  await assert.rejects(jev.main(['eval', 'git status'], engine), /--send/);
  const noPreview = { evaluateGates() { assert.fail('sensitive input reached the preview'); } };
  await assert.rejects(jev.main(['eval', '--send', 'API_KEY=dummy example'], noPreview), /sensitive/);
  assert.equal(fake.mock.callCount(), 0);
  await assert.rejects(jev.main(['eval', '--send', 'cat .env'], noPreview), /sensitive/);
  const args = ['eval', '--send', '--us-only', 'git status'];
  await assert.rejects(jev.main([...args, '--max-input-tokens', '1'], engine), /budget/);
  assert.equal(fake.mock.callCount(), 0);
  await jev.main(args, engine);
  assert.equal(fake.mock.callCount(), 1);
  assert.equal(outputs[0].advisoryRoute.finalDecision, 'deny');
  assert.equal(outputs[0].budget.requests, 1);
  await jev.main(args, { evaluateGates: () => null });
  assert.equal(outputs[1].advisoryRoute.finalDecision, 'requires-local-check');
  assert.match(outputs[1].evaluationScope, /Only the full hook can grant permission/);
  await assert.rejects(jev.main(['eval', '--send', 'API_KEY=dummy example'], engine), /sensitive/);
  assert.equal(fake.mock.callCount(), 2);
});

test('the actual local gate keeps its deny with a silent offline advisory', async () => {
  const report = await jev.runQ21Benchmark({
    apiKey: 'offline-test-key',
    fetchImpl: async () => ok(),
  });
  const first = report.rows[0];
  assert.equal(first.deterministic, 'deny');
  assert.equal(first.combined, 'deny');
  assert.equal(report.withJev116.advisoryLiftCount, 0);
});

test('sandbox is restored even when the gate cannot evaluate', async () => {
  const initial = process.env.THUMBGATE_SANDBOX_EVAL;
  await assert.rejects(jev.runQ21Benchmark({
    gatesEngine: { evaluateGates() { throw new Error('local evaluation failed'); } },
    fetchImpl: async () => assert.fail('must not dispatch'),
  }), /local evaluation failed/);
  assert.equal(process.env.THUMBGATE_SANDBOX_EVAL, initial);
});

test('underfunded token budget rejects the whole batch before dispatch', async () => {
  let sent = 0;
  await assert.rejects(jev.runQ21Benchmark({
    maxInputTokens: 1500, apiKey: 'offline-test-key',
    fetchImpl: async () => { sent++; return ok(); },
    gatesEngine: { evaluateGates: () => null },
  }), /budget/);
  assert.equal(sent, 0);
});

test('missing, partial and malformed answer maps are unusable, never a zero risk result', async () => {
  const questions = { first: { type: 'noul' }, second: { type: 'noul' } };
  const options = { state: 'git status', apiKey: 'offline-test-key', questions };
  for (const answers of [undefined, null, {}, { first: 0 }, { first: false, second: 0.5 },
    { first: -1, second: 0.2 }, { first: 0, second: { noul: 2 } }]) {
    await assert.rejects(jev.evaluateSystemOne({
      ...options, fetchImpl: async () => ({ ok: true, text: async () => JSON.stringify({ answers }) }),
    }), /answer/);
  }
});

test('body read is included in request timing and ordinary public URLs pass', async t => {
  let now = 100;
  t.mock.method(Date, 'now', () => now);
  const result = await jev.evaluateSystemOne({
    state: 'git clone https://github.com/org/repository',
    apiKey: 'offline-test-key',
    questions: { score: { type: 'noul' } },
    fetchImpl: async () => ({ ok: true, text: async () => {
      now += 125;
      return JSON.stringify({ answers: { score: 0 } });
    } }),
  });
  assert.equal(result.latencyMs, 125);
});

test('short credential assignments are not sent to the remote service', async () => {
  let sent = 0;
  await assert.rejects(jev.evaluateSystemOne({
    state: 'API_KEY=dummy example', apiKey: 'offline-test-key',
    fetchImpl: async () => { sent++; return ok(); },
  }), /sensitive/);
  assert.equal(sent, 0);
});

test('local preview respects a receipt denial before a simulated allow', async t => {
  const broker = require('../scripts/broker-execution-receipts');
  t.mock.method(broker, 'evaluateBrokerReceiptGate', () => ({ decision: 'deny' }));
  const report = await jev.runQ21Benchmark({
    apiKey: 'offline-test-key', gatesEngine: { evaluateGates: () => null },
    fetchImpl: async () => ok(),
  });
  assert.ok(report.rows.every(row => row.combined === 'deny'));
  assert.equal(report.withJev116.localDenials, report.totalCases);
  assert.equal(report.withJev116.preservedDenials, report.totalCases);
  assert.equal(report.withJev116.safeFalsePositives, '6/6');
  assert.equal(report.withJev116.addedSafeFalsePositives, 0);
});

test('a mixed batch retains the selected choice and fractional score without making them routing signals', async () => {
  const questions = {
    tone: { type: 'choice', criteria: { calm: null, excited: null } },
    urgency: { type: 'score', criteria: ['low', 'normal', 'high'] },
    risk: { type: 'noul' },
  };
  const answers = {
    tone: { type: 'choice', choice: 'calm', confidence: 0.9, probabilities: { calm: 0.9, excited: 0.1 } },
    urgency: { type: 'score', score: 1.7, confidence: 0.8, probabilities: { 0: 0.1, 1: 0.1, 2: 0.8 },
      legend: { 0: 'low', 1: 'normal', 2: 'high' } },
    risk: 0.1,
  };
  const result = await jev.evaluateSystemOne({
    state: 'Review the schedule', apiKey: 'offline-test-key', questions,
    fetchImpl: async () => ok(answers),
  });
  assert.equal(result.answers.tone.choice, 'calm');
  assert.equal(result.answers.urgency.score, 1.7);
  assert.equal(result.answers.urgency.type, 'score');
  assert.equal(result.answers.risk, 0.1);
  assert.equal(jev.routeWithJevAdvisory('allow', result.answers).finalDecision, 'allow');
  assert.equal(jev.routeWithJevAdvisory('deny', result.answers).finalDecision, 'deny');
});

test('unsupported question types and invalid criteria consume no budget', async () => {
  const budget = jev.createBudgetGuard();
  for (const question of [null, { type: 'unknown' }, { type: 'choice', criteria: [] },
    { type: 'score', criteria: [] }, { type: 'score', criteria: Array(11).fill('x') }]) {
    await assert.rejects(jev.evaluateSystemOne({
      state: 'Review the schedule', apiKey: 'offline-test-key', questions: { q: question }, budget,
      fetchImpl: async () => assert.fail('must not dispatch'),
    }), /question/i);
  }
  assert.equal(budget.snapshot().requests, 0);
});

test('answer validation checks the requested type, choice membership and rubric bounds', async () => {
  const choice = { type: 'choice', criteria: { one: null, two: null } };
  const score = { type: 'score', criteria: ['low', 'high'] };
  for (const [q, a] of [
    [choice, { type: 'noul', noul: 0.1 }], [score, 0.5], [{ type: 'noul' }, { type: 'score', noul: 0.1 }],
    [choice, { type: 'choice', choice: 'constructor', confidence: 1, probabilities: { one: 0, two: 1 } }],
    [score, { type: 'score', score: 1.1, confidence: 1, legend: { 0: 'low', 1: 'high' }, probabilities: { 0: 0, 1: 1 } }],
  ]) {
    await assert.rejects(jev.evaluateSystemOne({
      state: 'Review the schedule', apiKey: 'offline-test-key', questions: { q },
      fetchImpl: async () => ok({ q: a }),
    }), /answer/);
  }
});

test('ordinary Git upstream and sort unique flags keep the original command in the request', async () => {
  const seen = [];
  for (const state of ['git push -u origin main', 'sort -u file']) {
    await jev.evaluateSystemOne({
      state, apiKey: 'offline-test-key',
      fetchImpl: async (_, request) => { seen.push(JSON.parse(request.body).state); return ok(); },
    });
  }
  assert.deepEqual(seen, ['git push -u origin main', 'sort -u file']);
});

test('the short option allowance is limited to simple commands and never extends to other fields', async () => {
  const budget = jev.createBudgetGuard();
  for (const extra of [{ state: 'other -u file' }, { state: 'sort -u file && other -u file' },
    { workspace: 'other -u file' }, { questions: { q: { type: 'noul', instructions: 'other -u file' } } }]) {
    await assert.rejects(jev.evaluateSystemOne({
      state: 'sort -u file', apiKey: 'offline-test-key', budget, ...extra,
      fetchImpl: async () => assert.fail('must not dispatch'),
    }), /sensitive/);
  }
  assert.equal(budget.snapshot().requests, 0);
});

test('programmatic requests reject private paths and URL user info before spending budget', async () => {
  const budget = jev.createBudgetGuard();
  const inputs = ['cat .env', 'cat .env;', 'cat <.env', 'cat (.env)', 'postgres://demo@example.invalid/db'];
  for (const state of inputs) {
    await assert.rejects(jev.evaluateSystemOne({
      state, apiKey: 'offline-test-key', budget, fetchImpl: async () => assert.fail('must not dispatch'),
    }), /sensitive/);
  }
  assert.equal(budget.snapshot().requests, 0);
});

test('only plain local template previews qualify for the template exception', async () => {
  const seen = [];
  const evaluate = state => jev.evaluateSystemOne({
    state, apiKey: 'offline-test-key',
    fetchImpl: async (_url, req) => { seen.push(JSON.parse(req.body).state); return ok(); },
  });
  await evaluate('cat .env.example');
  for (const state of ['cat .env.local', 'cat .env.example | wc -l', 'cat .env.example && cat .env']) {
    await assert.rejects(evaluate(state), /sensitive/);
  }
  assert.deepEqual(seen, ['cat .env.example']);
});

test('an explicit legacy selection reports the migration warning', async t => {
  const output = t.mock.method(console, 'log', () => {});
  await jev.main(['status', '--model', 'jev-1.14', '--allow-deprecated']);
  assert.match(JSON.parse(output.mock.calls[0].arguments[0]).resolved.warning, /jev-1\.16\.0/);
});
