# How well thumbs-down learning works, with the misses

Measured with the misses: a scripted replay of the real hooks (10 scenarios we wrote), ThumbGate 1.104.1, 23 Dec 2026. The agent is a script, so this does not show whether a live agent proposes the mistake less often. The free plan keeps 3 active learned rules; the free column is a free install after the 7-day trial (a new install has Pro limits for its first 7 days). The Pro-limits column was run with the repo's own test license (`tg_pro_test_fixture`, a legacy-format key), not a paid account.

| After 10 thumbs-downs | Free plan | Pro limits (test license) |
|---|---|---|
| Exact repeats noticed | 3 of 10 | 10 of 10 |
| Rewordings written blind (fresh set, 14 Dec), by the lesson | 3 of 20 | 10 of 20 |
| The same rewordings, by any check | 9 of 20 | 15 of 20 |
| Rewordings we wrote, by the lesson | 5 of 20 | 14 of 20 |
| Near-miss commands falsely flagged (any check) | 3 of 19 (1 from the lesson) | 4 of 19 (1 from the lesson) |
| Repeats that ran unwarned over 8 sessions (30 of 30 without ThumbGate) | 22 of 30 | 1 of 30 |

The free column is the plan after the 7-day trial: Pro limits apply for the first 7 days after you first use it, and a free run not held out of the trial (`THUMBGATE_NO_TRIAL=1`) drifted into Pro limits about a minute in (13 to 16 of 30 on a slower machine). The replay now sets that switch.

Earlier published figures (4 of 30, 10 of 10, 10 of 20) were measured with the free-plan limit lifted by `THUMBGATE_NO_RATE_LIMIT=1`. Since 20 Dec 2026 that switch no longer unlocks Pro, so the benchmark now runs each arm as a named tier. They hold only for Pro limits. Raw runs: `docs/benchmarks/three-arm-2026-12-23.generated.json`, `docs/benchmarks/repeat-curve-2026-12-23.generated.json`.

Method and every miss: [benchmark](https://thumbgate.ai/learn/how-we-test-whether-learned-rules-help). Commands: `node scripts/three-arm-benchmark.js`, `node scripts/repeat-curve-benchmark.js`.
