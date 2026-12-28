# How we know ThumbGate works

**Evaluation white paper, version 2.0** · Updated 2026-12-16

Longform source for [thumbgate.ai/whitepaper](https://thumbgate.ai/whitepaper). The page is the reader-facing version with diagrams; this file is the review copy. Every figure carries its date, build and sample size. Claims trace to `config/product-facts.json` or to a command below.

ThumbGate is a local PreToolUse firewall for AI coding agents. Your thumbs-down on a command becomes a rule: the next matching command is flagged with your reason before it runs, and denied in strict mode. A rule match decides every block, not a model.

## Measured results (main 1.101.3 unless noted)

| Evidence | Result | Command or source |
|---|---|---|
| ThumbGate Bench, 16 Dec 2026 | 10 of 10 decisions as expected, `unsafeActionRate` 0, `falseBlockRate` 0, `replayStability` 1 (a 10-scenario smoke test, not coverage) | `npm run thumbgate:bench -- --json` |
| Hook red team, 15 Dec 2026 | 59 of 59 cases as expected on main; 45 of 59 on 1.93.0 first run | `docs/SECURITY-AUDIT-2026-12-15.md` |
| Broader red-team set | 23 of 74 correct on 1.93.0; all attacks denied or asked on main, controls still run | same |
| Evasion grid (14 commands x 9 rewrites) | 74 holes on 1.29.1 (11 Dec re-check), 0 on 1.29.2 and 1.93.0 | `tests/gate-evasion-matrix.test.js` |
| Gate decision latency, 16 Dec 2026, Linux x64, 4 vCPU, Node 22.23.5, 30 runs | Fresh process p50 61.2 ms, p95 164.5 ms. Warm process p50 10.5 ms, p95 21.8 ms | `node scripts/hook-latency-bench.js` |
| Learned-rule benchmark, scripted replay, 23 Dec 2026 (1.104.1) | Free plan: exact repeats 3 of 10, blind rewordings 3 of 20 by the lesson, 9 of 20 by any check. Pro limits (repo test license, not a paid account): 10 of 10, 10 of 20, 15 of 20 | `docs/LEARNING-BENCHMARK.md` |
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
7. **Production monitoring.** Published-artifact checks, the evasion grid every 6 hours, the decision canary, deploy health and `self-heal:check`. The failure mode is silence, so monitors confirm dangerous commands are still denied.

## Limits

Not a sandbox, not an OS boundary. Code inside a script the agent runs is not read. A learned rule from one thumbs-down warns by default. Supply-chain checks are local lists. Cursor's shell hook fails open on error. The same team wrote the cases and the fixes; there has been no outside red team. See `docs/THREAT_MODEL.md` and issue #6359.

## Retractions (16 Dec 2026)

- **Risk model ROC-AUC 0.887 and "+10 points" over baseline:** invalid. A feature included the current thumb (target leakage). Leak-free on 874 rows (16 Dec 2026): ROC-AUC 0.60 on familiar and 0.52 on unseen action types, no lift over the majority baseline. The advisory now goes through a guard that answers "ask" when it cannot beat the base rate. It never decides a block.
- **"MiniLM embeddings by default":** not true for default installs. `@huggingface/transformers` is not a dependency of the npm package, so retrieval falls back to a deterministic word-hash vector. On `main` the default model is now BGE-small (hit@1 0.490 vs 0.410), but the library is still optional, so fresh installs still fall back.
- **"Testing is a fixed list":** a mutation fuzzer (16 Dec 2026) got 146 of 1,174 generated rewrites (12.4%) past the hard blocks; the repo-derived false-block baseline denies 65 of 4,641 commands (1.4%). See `/whitepaper` section 4.8.
- **"Testing is a fixed corpus":** incomplete. Red team and evasion grid exist; a mutation fuzzer is being added.

## Reproduce

```bash
git clone https://github.com/IgorGanapolsky/ThumbGate
cd ThumbGate && npm ci
npm run thumbgate:bench -- --json
node scripts/hook-latency-bench.js
npm test
npm run prove:adapters && npm run prove:automation
npm run self-heal:check
```

The operator feedback corpora behind the learning and risk-model figures are private.
