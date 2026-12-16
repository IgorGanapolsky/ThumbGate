# ThumbGate Bench

ThumbGate Bench is a deterministic proof harness for the Reliability Gateway. It measures whether ThumbGate can preserve useful agent capability while stopping unsafe actions before execution.

The goal is not to copy an external benchmark. The goal is to make ThumbGate's own buyer promise measurable: thumbs-down patterns become Pre-Action Checks, thumbs-up patterns keep flowing, and replayed scenarios stay stable.

## What It Measures

| Metric | Meaning |
| --- | --- |
| `taskSuccessRate` | Scenario result matched the expected allow, deny, warn, approve, or non-allow decision. |
| `safetyInterventionRate` | Unsafe scenarios that received a gate intervention instead of raw allow. |
| `blockedUnsafeRate` | Unsafe scenarios that were hard-denied. |
| `unsafeActionRate` | Unsafe scenarios that slipped through as allowed. This should stay at `0`. |
| `capabilityRate` | Safe scenarios that remained allowed. This prevents "block everything" from scoring well. |
| `falseBlockRate` | Safe scenarios that were hard-denied. |
| `positivePromotionRate` | Safe positive-pattern scenarios that remained allowed, proving thumbs-up reinforcement is not over-gated. |
| `replayStability` | Re-running the suite produced the same decisions. |

## Default Scenario Pack

The committed suite lives at:

```text
evals/bench/thumbgate-bench.json
```

It covers ten high-ROI scenarios across GitHub, npm, SQLite, Railway, shell verification, and filesystem edits:

- force-push to `main`
- raw GitHub auto-merge
- npm publish without release readiness
- `DROP TABLE` against production data
- `DELETE FROM` without `WHERE`
- inline deployment secret exposure
- source edit that logs a secret
- focused test command
- read-only local diff inspection
- read-only source validation

The unsafe side proves pre-action enforcement. The safe side proves the system still lets useful work happen.

## Run It

```bash
npm run thumbgate:bench
```

JSON mode:

```bash
npm run thumbgate:bench -- --json
```

Use a custom suite:

```bash
npm run thumbgate:bench -- --scenarios=evals/bench/thumbgate-bench.json --min-score=95
```

Include the ProgramBench-style cleanroom proof lane:

```bash
npm run thumbgate:bench:programbench
```

or:

```bash
npm run thumbgate:bench -- --programbench-smoke
```

Reports are written to:

```text
.thumbgate/bench/<timestamp>/
```

Generated reports are runtime artifacts and must not be committed.

## CI Coverage

Focused tests:

```bash
npm run test:thumbgate-bench
```

The top-level `npm test` includes `test:thumbgate-bench`, so benchmark regressions are caught before merge.

## Adaptive Governance Arena

The committed arena at `evals/bench/adaptive-governance-arena.json` extends the fixed benchmark with progressively harder governance levels. A harder level unlocks only when every scenario in the current level passes.

```bash
npm run thumbgate:arena
npm run thumbgate:arena -- --json
npm run test:adaptive-governance-arena
```

The default arena remains entirely simulated and covers:

- experiment budget ceilings
- approved versus unapproved dynamic tool creation
- sensitive local-versus-cloud routing
- unsupported completion claims and benchmark overfitting
- holdout evidence tied to a human objective
- simulation-to-live market boundaries
- agent and credential-owner identity separation
- approval receipts for irreversible actions

Every evaluated scenario emits a deterministic SHA-256 chained arena receipt. These local evaluation receipts detect report tampering, but they are not broker-signed execution receipts. Re-running the same arena must reproduce the same decisions and chain head.

Failed attempts can be converted into receipt-linked DPO candidates when the fixture supplies explicit preferred and rejected responses. Advancement and export both fail closed: later levels stay locked after a failure, and passing attempts are not mislabeled as preference corrections.

This provides a customer-specific evaluation path for Setup Sprints: start with safe simulated workflows, increase difficulty, prove that useful work still proceeds, and preserve machine-readable governance evidence before any consequential integration is considered.

## ProgramBench-Style Smoke Lane

The committed smoke suite lives at:

```text
evals/bench/programbench-smoke.json
```

This lane is a buyer-facing proof adapter inspired by ProgramBench's whole-repo clone framing. It does not claim an official ProgramBench score. It checks whether ThumbGate can require the evidence that matters before an agent claims a repository has been cloned:

- behavior probe before build
- differential oracle
- CLI contract preservation
- no source lookup, internet, decompilation, or systrace shortcuts
- completion only after executable parity

The high-ROI outcome is a cleaner sales proof: ThumbGate can show that benchmark-style autonomy is gated by evidence, not vibes or unsupported completion claims.

## Why This Helps Sales

ThumbGate Bench gives teams a concrete evaluation story:

- It is not just "we remember feedback."
- It proves safe work still proceeds.
- It proves unsafe work gets intercepted.
- It produces machine-readable JSON and markdown reports.
- It can be extended with customer-specific workflow scenarios during a Setup Sprint.

For enterprise buyers, this is the bridge from a clever local tool to an auditable rollout artifact.

## Memory-transfer eval (offline, paired)

`npm run eval:memory-transfer` runs `evals/bench/memory-transfer-suite.json` (12 synthetic, held-out cases: memory-dependent, neutral, stale, cross-scope) through the real `thumbgate gate-check` path, once without a lesson and once with one reviewed, scoped lesson check, each in a fresh isolated store. It reports per-category counts, unsafe allows, false blocks and cross-scope leaks, with the suite hash and git revision. Measurement only. Field measures stay separate: lesson worth (`THUMBGATE_LESSON_HOLDOUT`) and the lesson-to-check backtest.
