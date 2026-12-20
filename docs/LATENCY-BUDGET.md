# Latency budget — gate path

Source: Anthropic, *Reducing latency* (platform.claude.com/docs/en/test-and-evaluate/strengthen-guardrails/reduce-latency), applied 2026-12-20. Measure first, optimize second; never trade verdict quality for speed prematurely.

## Audit (2026-12-20, local clone)
- `gate-check` cold spawn measured ~1.9s wall for a trivial Read — dominated by node startup + module load, not gate logic (in-process budget 25ms).
- `hooks/hooks.json`: two sequential PreToolUse node spawns, **no hook timeouts set** — worst case unbounded.
- Existing timeouts: Kiro bridge 3s fail-open; gates-engine subprocess 5s/8s; metric race 3s.
- `src/latency-budget.js` tracks simulated hops (standard_agent SLA 500ms, governance_gate 25ms) but nothing enforces it on the real hook path.
- `scripts/hook-latency-bench.js` currently crashes in the dirty local clone (`resolveGitToplevelFast is not a function`) — fix/verify on fresh main before trusting bench numbers.

## Budgets (`scripts/gate-latency-policy.js`)
| Path | Budget |
|---|---|
| PreToolUse p50 / p95 | 250ms / 750ms |
| PreToolUse hard timeout (fail-open) | 3000ms |
| In-process governance check | 25ms |
| Streaming TTFT (user-facing LLM) | 800ms |
| Verdict cache | 60s TTL, 512 entries |

## Anthropic levers, mapped
1. **Right model:** no LLM in the hot path at all. Async classify/judge = Haiku, low effort (fastest/cheapest control).
2. **Prompt/output length:** hard `max_tokens` caps (classify 64, judge 256), verdict-first so a cut stays parseable; concise prompts, sentence-count limits over word counts.
3. **Streaming:** any user-facing LLM surface streams; TTFT is the metric, not total time. Gate verdicts never wait on a stream.
4. **Local:** verdict cache for repeat calls, parallel independent checks (latency = slowest, not sum), timeout + fail-open so a slow gate never bricks the agent (catastrophic local-regex denies stay synchronous and fast).

## Next (ranked)
1. Add `timeout` to every hook in hooks.json (3s PreToolUse).
2. Merge the two PreToolUse spawns into one process, or keep a warm daemon.
3. Fix hook-latency-bench on fresh main; gate p95 in CI against 750ms.
