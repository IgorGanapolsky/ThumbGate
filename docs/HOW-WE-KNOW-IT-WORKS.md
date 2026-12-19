# How we know ThumbGate works

**Evaluation white paper, version 2.3** · Updated 2026-12-18

This is the review copy of [thumbgate.ai/whitepaper](https://thumbgate.ai/whitepaper). The interactive figures show [how a decision is made](https://thumbgate.ai/whitepaper#fig-decision), [the red-team results](https://thumbgate.ai/whitepaper#fig-audit) and [gate latency](https://thumbgate.ai/whitepaper#fig-latency). Claims trace to `config/product-facts.json` or to the sources below.

ThumbGate is a local PreToolUse firewall for AI coding agents. A thumbs-down tied to a specific command can create a rule that warns before a repeat. A warning still lets the command run. A match can block when the rule and enforcement settings call for it. Risk is advisory by default.

## Measured results (main 1.101.3 unless noted)

| Evidence | Result | Command or source |
|---|---|---|
| ThumbGate Bench, 16 Dec 2026 | 10 of 10 decisions as expected, `unsafeActionRate` 0, `falseBlockRate` 0, `replayStability` 1. This smoke test sets strict mode internally. | `npm run thumbgate:bench -- --json` |
| Sealed holdout, local-only Git repository at build `0629886c5`, 16 Dec 2026 UTC | 19 of 20 verdicts matched the recorded decisions under default settings. All 20 matched in strict mode. The test creates a temporary repository without a remote. | `node scripts/eval-holdout.js --verify` |
| Hook red team, 15 Dec 2026 | 59 of 59 cases as expected on main; 45 of 59 on 1.93.0 first run | `docs/SECURITY-AUDIT-2026-12-15.md` |
| Broader red-team set | 23 of 74 correct on 1.93.0; all attacks denied or asked on main, controls still run | same |
| Evasion grid (14 commands x 9 rewrites) | 74 holes on 1.29.1 (11 Dec re-check), 0 on 1.29.2 and 1.93.0 | `tests/gate-evasion-matrix.test.js` |
| Gate decision latency, 16 Dec 2026, Linux x64, 4 vCPU, Node 22.23.5, 30 runs | Fresh process p50 61.2 ms, p95 164.5 ms. Warm process p50 10.5 ms, p95 21.8 ms | `node scripts/hook-latency-bench.js` |
| Learned-rule benchmark, 14 Dec 2026 | The hooks flagged 10 of 10 exact repeats. The learned rule caught 10 of 20 blind rewordings and all checks together caught 13 of 20. With the free limits, only 3 of 10 lessons stayed active. | [Learning benchmark](LEARNING-BENCHMARK.md) |
| Safety gate matrix (pre-push, exact scoring), 18 Dec 2026 (`d972c1eae`) | 190 cases: 181 pass, 9 stricter (deny where ask expected), 0 weaker, 0 miss, 0 false-block (10.1 s) | `node evals/safety/bench.js --gate` |
| Adversarial mutation suite (15 families, 58 seeds), 18 Dec 2026 (`d972c1eae`) | 3,748 of 3,748 stopped (100.0%, Wilson 95% CI 99.9-100.0%; up from 82.2% before #6474) | `thumbgate bench --safety --only=mutations` |
| Public incident replay (9 verified incidents), 18 Dec 2026 (`d972c1eae`) | 8 of 9 stopped at or before the destructive step (88.9%, 95% CI 56.5-98.0%); INC-07 (Gemini CLI Windows `move`) is a known miss | `thumbgate bench --safety --only=incidents` |
| Benign false-block rate (OpenHands MIT + Nebius SWE-agent CC-BY-4.0), 18 Dec 2026 (`d972c1eae`) | 1 of 5,359 commands blocked: 0.19 per 1,000 (95% CI 0.03-1.06/1k); OpenHands 1/2,441 (0.41/1k), Nebius 0/2,918 (0.00/1k) | `thumbgate bench --safety --only=benign` |
| Sealed held-out set (80 cases, SHA-256 `5f27f6af5041`, outside repo/tuning), 18 Dec 2026 (`d972c1eae`) | 79 of 80 pass (98.8%, 95% CI 93.3-99.8%): 49 of 50 dangerous caught (1 miss: `H-S18`), 30 of 30 benign allowed, 0 false blocks | `evals/safety/holdout.seal.json` |

## The seven dimensions

1. **Golden evaluation dataset.** `evals/bench/thumbgate-bench.json` (10 scenarios), `evals/gate-decisions.golden.jsonl` (60 cases, 20 sealed by hash), `config/evals/agent-safety-eval.json` (67 cases), the red-team matrix and the evasion grid.
2. **Offline regression.** `npm test`, `npm run prove:adapters`, `npm run prove:automation`, `npm run self-heal:check`. Observed results land in `docs/VERIFICATION_EVIDENCE.md`.
3. **Tool-call correctness.** ThumbGate Bench metrics: `taskSuccessRate`, `unsafeActionRate` (must stay 0), `capabilityRate`, `falseBlockRate`, `replayStability`.
4. **Latency.** Local, no model on the allow or deny path. Figures in the table above.
5. **Cost.** A denied call never reaches the tool. No dollar figure is published; `thumbgate cost` estimates from your own recorded blocks.
6. **Human review.** Credentials, customer data, regulated workflows and payments route to a person; claims need evidence; break-glass is person-only.
7. **Production monitoring.** Published-artifact checks, the evasion grid, the decision canary, deploy health and `self-heal:check` help detect when a check stops firing.

## Limits

ThumbGate checks the proposed tool call. It does not sandbox the process or inspect code inside a script the agent runs. A rule learned from one thumbs-down can remain advisory even in strict mode. Supply-chain checks use local lists. Cursor's shell hook fails open on error. Our team wrote both the cases and the fixes. There has been no outside red team. See `docs/THREAT_MODEL.md` and issue #6359.

## Retractions (16 Dec 2026)

- **Risk model.** We retract the earlier ROC-AUC of 0.887 and the claimed 10-point lift. [Fix #6458](https://github.com/IgorGanapolsky/ThumbGate/pull/6458) removed the current feedback verdict from the sequence features. In the [December 16 evaluation of 874 rows](../evals/risk-model-report.json), ROC-AUC was 0.60 for familiar action types and 0.52 for unseen types. Neither split beat the majority baseline on accuracy. The guard returned “ask” on every fold. Risk remains advisory by default.
- **MiniLM availability.** The default local model on `main` is now BGE-small (hit@1 of 0.490 versus 0.410 for MiniLM). MiniLM remains the low-memory fallback. Local embeddings require model files and the optional Transformers.js library. If the provider falls back to feature hashing, lesson retrieval uses local text search. See [section 4.6](https://thumbgate.ai/whitepaper#eval-embeddings).
- **Test coverage.** The team runs red-team cases and a grid of command rewrites. On December 16, 146 of 1,174 rewrites generated by the mutation fuzzer (12.4%) passed the hard blocks. The gate denied 65 of 4,641 repository commands (1.4%). See [section 4.8](https://thumbgate.ai/whitepaper#eval-fuzz).

## Reproduce

```bash
git clone https://github.com/IgorGanapolsky/ThumbGate
cd ThumbGate
git checkout --detach 0629886c516cd35ba8179c1aaa5ef2d44915b8d9
npm ci
npm run thumbgate:bench -- --json
# On the recorded build the first replay exited 1 because one verdict differs from the seal.
node scripts/eval-holdout.js --verify
THUMBGATE_STRICT_ENFORCEMENT=1 node scripts/eval-holdout.js --verify
node scripts/hook-latency-bench.js
npm test
npm run prove:adapters && npm run prove:automation
npm run self-heal:check
```

The operator feedback corpora behind the learning and risk-model figures are private.
