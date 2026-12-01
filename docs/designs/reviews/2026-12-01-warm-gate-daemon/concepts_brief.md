# Concepts brief: warm gate-check daemon and verdict diff

Elephant: Claude, 1 Dec 2026. Written for an autonomous run: the owner (Igor Ganapolsky) asked to "take their ideas, see how we can improve ours" about Anthropic's post on migrating the Messages API to Rust (anthropic.com/research/migrating-api-to-rust). Nobody was available to answer brainstorm questions, so the assumptions below are mine, drawn from the repository and measurements.

## Idea

Each Claude Code PreToolUse hook runs `thumbgate gate-check` as a fresh Node process. Measure where the time goes, and cut it without changing any verdict.

## What the post teaches that transfers

- Verification, not translation, is the bottleneck: run old and new paths on the same inputs and require identical output before trusting the new path (differential or shadow testing).
- Describe mismatches by shape (fingerprints), not by content, so reports carry no user data.
- A partial rewrite gave them 8 to 10%; measure first.
- Roll out in stages behind a flag.

## Measurements (Linux, Node 22, 30 runs)

- Node startup floor: 22 ms p50.
- Cold `gate-check`: 141 ms p50, 178 ms p95.
- The same evaluation in a warm process: about 9 ms.
- So about 94% of a hook call is process start, loading about 430 modules and first-run JIT. A Rust port of the gate logic saves at most about 9 ms. A lean entry point saved 5 to 10 ms.

## Agreed direction

1. A verdict-diff harness and corpus: replay tool calls through a cold process per call and through a warm path, require byte-identical output.
2. An opt-in warm daemon on a Unix socket that the CLI asks first, with a cold fallback on any failure, so a daemon problem costs speed, never a verdict.
3. A latency bench so the numbers can be re-measured.
4. No Rust. No change to any gate rule or to `scripts/gates-engine.js`.

## Assumptions

- Opt-in first (`THUMBGATE_GATE_DAEMON=1`), default flip only in a later PR after dogfooding and a 100% daemon diff.
- Unix only; Windows stays cold.
- Same-user trust boundary: the socket lives in a 0700 directory owned by the user.
