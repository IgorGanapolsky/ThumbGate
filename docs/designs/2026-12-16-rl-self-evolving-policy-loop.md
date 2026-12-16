# Design Doc: Unified RL Self-Evolving Policy Loop (`thumbgate evolve`)

Date: 2026-12-16
Author: Antigravity (CTO execution for Igor Ganapolsky)
Status: Implemented & tested on branch `antigravity/rl-evolution-loop`

## Problem

In December 2026, generic out-of-the-box static safety gates (`force-push`, `rm -rf ~`, `DROP TABLE`) are table stakes covered by Claude Code native permissions, CC Safety Net, CrowdStrike, and Cloudflare. ThumbGate already contains strong local learning primitives (`scripts/thompson-sampling.js`, `scripts/self-improve.js`, `scripts/thumbs-up-auto-approve.js`, `scripts/thumbs-up-effects.js`, `scripts/observed-failure-learner.js`, `scripts/evolution-state.js`), yet they are fragmented across separate scripts and hidden behind manual/opt-in paths.

Specifically, PR #6546 (`docs/positioning/2026-12-learning-system.md`) identified two critical product gaps blocking ThumbGate from truthfully demonstrating self-improvement and measurable policy evolution:
1. **Closed-loop self-tuning with safe rollback:** `improve` only proposes unless manually applied and lacks atomic pre-mutation rollback snapshots.
2. **Visible "your gate got better" score & trend:** No single measurable 0–100 Policy Health Score tracks repeat-mistake decay, false-positive override decay, 👍 earned-autonomy growth, and zero-thumbs observed-failure healing over time — nor is there a fast, reproducible `--demo` mode showing the full 30-day evolution curve on real code.

## Proposed Design

Introduce `scripts/evolution-loop.js` exposed as `thumbgate evolve` (alias `rl-evolve`):

1. **Time-Decayed Beta-Bernoulli Reward Posteriors (`computeCategoryPosteriors`)**
   - Reads local `feedback-log.jsonl` using exponential time decay `w(age) = max(2^(-ageDays / half_life_days), decay_floor)` (reading `evolution-state.js` hyperparameters).
   - Emits per-category posterior mean, 95% credible interval, sample count, and calibration flag (`samples >= 5`), with zero external dependencies and no paywall error on local inspection.

2. **Composite Policy Health Score (`computeEvolutionScore`, 0–100)**
   - Four transparent, independently measured dimensions:
     - **Learning (30 pts):** Repeat mistakes per 100 lesson injections (`0/100 -> 30`, `>=50/100 -> 0`).
     - **Precision (30 pts):** Human override share across gate fires (`0% -> 30`, `>=50% -> 0`).
     - **Earned Autonomy (20 pts):** Active 👍 auto-approve patterns and recorded 👍 effects.
     - **Self-Healing (20 pts):** Zero-thumbs observed failure patterns retired (`healed` + `taught`) and resolved noisy gates.
   - Explicitly tracks `measuredDimensions` (`0..4`) so new workspaces never fabricate fake 100/100 scores.

3. **Bounded, Rollbackable Self-Tuning (`runEvolutionCycle` & `rollbackEvolution`)**
   - Default mode is `propose` (read-only dry-run).
   - `--apply` (or `THUMBGATE_EVOLVE_MODE=safe-auto`) writes an atomic pre-evolution snapshot (`evolution-loop-snapshots/<cycleId>.json`) before mutating `auto-promoted-gates.json`:
     - **Self-Harden (`warn -> block`):** Learned warn gates with `>= 3` clean fires, `0` overrides, and `strong` backtest evidence.
     - **Self-Heal (`block -> warn`):** Learned block gates firing on prior safe actions or overridden `>= 1/3` of `>= 6` fires.
     - **Immutable Safety Floor:** Hand-made gates (`expiresAt == null` or `source === 'manual'`) and catastrophic/secret/self-protect gates are NEVER modified or loosened.
   - `--rollback [cycleId]` restores the exact pre-evolution gate & evolution state from the snapshot and logs a `rollback` entry to `evolution-loop-history.jsonl`.

4. **Deterministic 30-Day Sandbox Demo (`thumbgate evolve --demo`)**
   - Runs the real engine across 4 epochs (Day 1 → Day 7 → Day 14 → Day 30) inside an ephemeral `os.tmpdir()` directory, proving monotonic health improvement, self-hardening, false-positive self-healing, manual-floor preservation, and rollback fidelity without touching any user files.

## Alternatives Considered

1. **Modify `scripts/hook-pre-tool-use.js` directly in this PR:** Rejected to avoid colliding with the active worktree `antigravity/wire-observed-failure-self-heal-pretool` and to keep hot-path PreToolUse latency untouched (<10ms).
2. **Use an LLM in the evolution loop:** Rejected — violates ThumbGate's core architectural invariant (deterministic, local, auditable policy updates with zero LLM calls in the enforcement/tuning loop).
3. **Mutate gates silently without snapshots:** Rejected — autonomous policy evolution without instant 1-command rollback erodes developer trust.

## Files

- `scripts/evolution-loop.js` — Unified RL policy evolution engine, scorer, snapshot/rollback manager, and `--demo` runner.
- `bin/cli.js` — Wire `evolve` / `rl-evolve` command and `SUBCOMMAND_HELP` entry.
- `tests/evolution-loop.test.js` — Unit and end-to-end CLI tests covering posteriors, scoring, propose vs. safe-auto, manual-floor protection, rollback, and `--demo`.
- `docs/designs/2026-12-16-rl-self-evolving-policy-loop.md` — This design doc.
