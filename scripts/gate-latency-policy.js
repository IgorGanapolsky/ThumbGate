'use strict';
/**
 * Gate latency policy — Anthropic reduce-latency guidance applied to ThumbGate.
 * Source: platform.claude.com/docs/en/test-and-evaluate/strengthen-guardrails/reduce-latency
 * Levers: (1) right model — no LLM in the PreToolUse hot path; Haiku low-effort
 * only for async classify/judge. (2) prompt/output length — hard max_tokens caps,
 * verdict-first short answers. (3) streaming — TTFT budget for any user-facing
 * LLM surface; gate verdicts are local regex/cache, never streamed waits.
 * Plus local levers Anthropic's notebook pattern implies: measure first,
 * cache verdicts, parallelize independent checks, timeout + fail-open.
 */
const BUDGETS = Object.freeze({
  preToolUseP50Ms: 250,
  preToolUseP95Ms: 750,
  preToolUseHardTimeoutMs: 3000, // matches kiro bridge fail-open threshold
  governanceGateMs: 25, // in-process check, excludes node spawn
  ttftMs: 800, // streaming surfaces: time to first token
  verdictCacheTtlMs: 60_000,
  verdictCacheMaxEntries: 512,
});
const LLM_DEFAULTS = Object.freeze({
  hotPathModel: null, // never block a tool call on an LLM round-trip
  classify: { model: 'claude-haiku-5-5', effort: 'low', maxTokens: 64, stream: false, cache: '5m' },
  judge: { model: 'claude-haiku-5-5', effort: 'low', maxTokens: 256, stream: true, cache: '5m' },
  verdictFirst: true, // answer token first; max_tokens cut stays parseable
});

/** Race fn against budget; on timeout resolve fail-open sentinel (never throw into hook). */
function withTimeout(fn, ms = BUDGETS.preToolUseHardTimeoutMs) {
  return Promise.race([
    Promise.resolve().then(fn),
    new Promise((resolve) => setTimeout(() => resolve({ pass: true, reason: 'latency-timeout-fail-open', timeoutMs: ms }), ms).unref?.()),
  ]);
}

/** Run independent checks in parallel; total latency = slowest, not sum. */
async function parallelChecks(checks) {
  const results = await Promise.all(checks.map((c) => withTimeout(c.fn, c.timeoutMs)));
  return { pass: results.every((r) => r.pass !== false), results };
}

/** Bounded TTL verdict cache: repeat tool calls skip re-evaluation. */
class VerdictCache {
  constructor({ ttlMs = BUDGETS.verdictCacheTtlMs, max = BUDGETS.verdictCacheMaxEntries } = {}) {
    this.ttlMs = ttlMs; this.max = max; this.map = new Map();
  }
  get(key, now = Date.now()) {
    const hit = this.map.get(key);
    if (!hit || now - hit.at > this.ttlMs) { this.map.delete(key); return undefined; }
    return hit.value;
  }
  set(key, value, now = Date.now()) {
    if (this.map.size >= this.max) this.map.delete(this.map.keys().next().value);
    this.map.set(key, { value, at: now });
  }
}
module.exports = { BUDGETS, LLM_DEFAULTS, withTimeout, parallelChecks, VerdictCache };
