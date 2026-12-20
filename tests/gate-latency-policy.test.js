const assert = require('assert');
const { BUDGETS, LLM_DEFAULTS, withTimeout, parallelChecks, VerdictCache } = require('../scripts/gate-latency-policy');
(async () => {
  assert.equal(LLM_DEFAULTS.hotPathModel, null);
  assert.ok(LLM_DEFAULTS.classify.maxTokens <= 64 && LLM_DEFAULTS.judge.stream);
  assert.ok(BUDGETS.preToolUseP95Ms < BUDGETS.preToolUseHardTimeoutMs);
  // timeout fail-opens instead of bricking the hook
  const slow = await withTimeout(() => new Promise((r) => setTimeout(() => r({ pass: false }), 200)), 20);
  assert.equal(slow.reason, 'latency-timeout-fail-open');
  // parallel: 3x60ms checks finish well under sequential 180ms
  const t0 = Date.now();
  const par = await parallelChecks([0, 1, 2].map(() => ({ fn: () => new Promise((r) => setTimeout(() => r({ pass: true }), 60)) })));
  assert.ok(par.pass && Date.now() - t0 < 150, `parallel took ${Date.now() - t0}ms`);
  // benchmark: verdict cache hit is sub-ms
  const cache = new VerdictCache(); cache.set('k', { pass: true });
  const c0 = process.hrtime.bigint();
  for (let i = 0; i < 10000; i++) cache.get('k');
  const perHitMs = Number(process.hrtime.bigint() - c0) / 1e6 / 10000;
  assert.ok(perHitMs < 1, `cache hit ${perHitMs}ms`);
  assert.equal(cache.get('k', Date.now() + BUDGETS.verdictCacheTtlMs + 1), undefined);
  console.log(`gate-latency-policy: 6/6 (cache hit ${perHitMs.toFixed(4)}ms)`);
})();
