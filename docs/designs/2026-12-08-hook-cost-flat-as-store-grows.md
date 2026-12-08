# The per-call hook costs the same however big ~/.thumbgate grows

## Terms

**Hook call**: one `thumbgate gate-check` process (Claude Code PreToolUse, Cursor shell and MCP hooks). Each call is a new Node process, so nothing is cached in memory between calls.

**The store**: `~/.thumbgate` and the per-project `.thumbgate` folders. They hold append-only logs: `memory-log.jsonl`, `feedback-log.jsonl`, `diagnostic-log.jsonl`, `audit-trail.jsonl`, `decision-journal.jsonl`, `recent-commands.jsonl`, `blocks.log` and more. Nothing rotates them.

**Fail open on time**: when a hook has not answered inside its budget (`THUMBGATE_HOOK_BUDGET_MS`, 4000 ms; `THUMBGATE_CURSOR_MCP_BUDGET_MS`, 5000 ms), the hard-block floor decides alone and anything else is allowed with a `TIMEOUT` line in `blocks.log` (`scripts/gate-check-core.js`, `scripts/cursor-shell-gate.js`). This is intentional and stays.

## Problem

Field report, 8 Dec 2026 (Grok Build on the person's Mac): 1,310 `cursor-mcp-budget` timeouts from 6 to 8 Dec, so most checks failed open under load, and the same timeout blocked PR-write commands. The Mac's `~/.thumbgate` was 11 GB. An earlier fix (4 Dec) raised the MCP budget from 2500 to 5000 ms; the timeouts continued because the work grows with the store, so a bigger budget only delays the cliff.

Measured on this repository (one `gate-check` for `node build.js --prod`, a store file of 40 MB, median of two runs, baseline 335 ms with an empty store):

| Store file at 40 MB | Call time before | Why |
| --- | --- | --- |
| `feedback-log.jsonl` | 5,470 ms | `trainAndPersistInterventionPolicy` retrains inside the hook and reads 64 MiB of each log |
| `diagnostic-log.jsonl` | 2,150 ms | same retrain |
| `audit-trail.jsonl` | 1,670 ms | same retrain |
| `decision-journal.jsonl` | 850 ms | `readDecisionLog` reads the whole file, twice |
| `recent-commands.jsonl` | 620 ms | `readRows` reads the whole file to keep 60 rows |
| `memory-log.jsonl` (80 MB) | 737 ms | `buildRecentCorrectiveActionsContext` reads and splits the whole file on every call, even when lessons are skipped |

A separate cost with no growth: `computeExecutableHash` reads the whole `node` binary (123 MB) to SHA-256 it on every `node ...` command, because the gate `blocked-npx-content` has `pattern: ".*"` plus `executable_hash`, and the in-memory cache never hits across processes.

## Goals and non-goals

Goals: (1) no hook call reads a store file in full or a window over 16 MB, whatever the store's size; (2) the cost of a call with an 11 GB store equals the cost with an empty one, to within the fixed training window; (3) a test fails when a new per-call reader reads a growing log whole.

Non-goals: changing any gate's verdict, the fail-open rule, or the budgets; deleting data (retention and compaction ship separately, in their own change); making the policy retrain smarter.

## Plan

1. **`scripts/tail-lines.js` (new)**: `tailLines(file, { maxBytes })` opens the file, reads only the last `maxBytes`, drops a cut first line and returns complete lines. A missing or empty file returns `[]`.
2. **`scripts/gates-engine.js`**: `buildRecentCorrectiveActionsContext` reads `memory-log.jsonl` with `tailLines(..., 256 KiB)` instead of `readFileSync`. It still walks from the newest line and keeps the last three entries from the last 24 hours, so output is unchanged unless the newest three qualifying entries lie before the last 256 KiB (a 24-hour entry that far back means about 800+ newer entries; accepted).
3. **`scripts/gates-engine.js`**: `computeExecutableHash` keeps a small on-disk cache `~/.thumbgate/cache/exe-hash.json`, keyed by path, inode, size and mtime (the existing in-memory key), at most 64 entries. A miss hashes in 1 MiB chunks instead of loading the file. The key changes whenever the binary changes, so a replaced or edited executable is rehashed and `blocked-npx-content` still compares the real content hash.
4. **`scripts/decision-journal.js`**: `readDecisionLog` reads the newest 16 MiB through `tailLines`.
5. **`scripts/recent-commands.js`**: `readRows` reads the newest 64 KiB (60 rows of at most 400 characters fit).
6. **`scripts/intervention-policy.js`**: the default training window drops from 64 MiB and 500,000 entries per log to 8 MiB and 50,000 (`THUMBGATE_POLICY_TRAIN_MB` widens it for a person who retrains by hand), and refreshes that run inside a hook call (`getInterventionRecommendation` bootstrap, `scripts/audit-trail.js` staleness refresh) use 2 MiB and 5,000 entries.
7. **Test `tests/big-store-hook.test.js`**: fills 14 store files at 10 MB, preloads a `fs.readFileSync` and `fs.readSync` wrapper into the `gate-check` process and fails if any store file larger than 4 MB is read in full or any read window exceeds 16 MB. It also covers `tailLines`.

Verified after steps 1 to 6: 40 MB `feedback-log.jsonl` 5,470 ms down to 797 ms (baseline 335 ms); `diagnostic-log.jsonl` 2,150 to 794 ms; `audit-trail.jsonl` 1,670 to 734 ms; `decision-journal.jsonl` 850 to 517 ms; `recent-commands.jsonl` 620 to 360 ms; `memory-log.jsonl` 737 to 338 ms.

## Alternatives considered

- **Raise the timeout again**: rejected. It was tried on 4 Dec (2500 to 5000 ms) and the timeouts kept coming; the work grows with the store.
- **Compact or delete the store only**: needed, but a person who never runs it still hits the cliff. Compaction ships separately and makes this change a safety net rather than the only defence.
- **Run the policy retrain in a detached background process**: better latency, but a new process model inside a hook, with locking and lifetime questions. The smaller inline window is enough to keep the call flat; a background retrain can follow.
- **Drop `executable_hash` from `blocked-npx-content`**: rejected; it is a deliberate supply-chain control that survives renamed binaries.
- **Cache the hash only in memory**: already present and useless, since each hook call is a new process.

## Files

- `scripts/tail-lines.js` (new)
- `scripts/gates-engine.js` (protected: gate logic)
- `scripts/decision-journal.js`
- `scripts/recent-commands.js`
- `scripts/intervention-policy.js`
- `scripts/audit-trail.js`
- `tests/big-store-hook.test.js` (new)
- `package.json` (files list, test script), `tests/package-boundary.test.js`, `tests/public-bundle-ratchet.test.js`, `tests/public-core-boundary.test.js` (one new shipped file)
- `.changeset/hook-cost-flat.md`

## Risks and accepted trade-offs

- A learned policy trained on 8 MiB of recent history instead of 64 MiB may differ from one trained on everything. It is already advisory in warn-by-default mode, and the training window is a knob.
- `exe-hash.json` is a cache the agent could in principle rewrite. A forged entry would only make `blocked-npx-content` compare against a wrong hash for a binary whose path, inode, size and mtime match; an agent that can write to `~/.thumbgate` can already edit the gate files it protects against (`self-protect-config`). No new capability is granted.
- The `memory-log` tail can miss a 24-hour entry that is more than 256 KiB from the end; that entry is a reminder, not a block.

## Test plan

`node --test tests/big-store-hook.test.js` (new), `tests/intervention-policy*.test.js`, `tests/audit-trail*.test.js`, `tests/decision-journal*.test.js`, `tests/recent-commands*.test.js`, `tests/field-report-regression.test.js` and `tests/cli.test.js` unchanged and passing.
