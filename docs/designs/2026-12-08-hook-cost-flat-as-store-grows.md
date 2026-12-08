# The per-call hook costs the same however big ~/.thumbgate grows

## Terms

**Hook call**: one `thumbgate gate-check` process (Claude Code PreToolUse, Cursor shell and MCP hooks). Each call is a new Node process, so nothing is cached in memory between calls.

**The store**: `~/.thumbgate` and the per-project `.thumbgate` folders. They hold append-only logs: `memory-log.jsonl`, `feedback-log.jsonl`, `diagnostic-log.jsonl`, `audit-trail.jsonl`, `decision-journal.jsonl`, `recent-commands.jsonl`, `blocks.log` and more. Nothing rotates them.

**Gate**: a rule in `config/gates/*.json` (or learned from a thumbs-down) that matches a tool call and warns or denies. **Hard-block floor** (`evaluateBlockingFloor` in `scripts/gates-engine.js`): the denials that never fail open: every declarative gate whose deny refuses the call (`gateBlocks()`: the default hard-block list such as secrets, self-protect and force-push, plus gates made blocking by strict mode, opt-in or earning). The floor loop matches declarative gates only and does not use the learned score. **Intervention policy** (`scripts/intervention-policy.js`): a small learned model, retrained from the logs, whose recommendation feeds the workflow sentinel's risk score; the sentinel warns in the default warn-by-default posture and denies only in strict mode or for catastrophic classes. **Retrain**: refitting that model from the logs; today it can run inside a hook call when the saved model is missing or stale. Sizes are in MiB (1 MiB = 1,048,576 bytes) throughout.

**Strict mode / live governance**: `THUMBGATE_STRICT_ENFORCEMENT=1` or `THUMBGATE_GOVERNANCE_MODE=live`, resolved by `isStrictEnforcement`; every gate then denies instead of warning. **Constraints file**: the per-project record `loadConstraints` reads (for example `THUMBGATE_DELEGATION_MODE`), edited with `thumbgate` constraint commands. **Audit chain**: the hash-linked `audit-trail.jsonl`. **Field report**: the 8 Dec 2026 report from the owner's Mac relayed in the project thread (1,310 `cursor-mcp-budget` timeouts on an 11 GB store).

**Caps after this change (per hook call)**

| Reader | Before | After |
|---|---|---|
| `memory-log.jsonl` (recent corrective actions) | whole file | newest 1 MiB |
| `recent-commands.jsonl` | whole file | newest 64 KiB |
| `decision-journal.jsonl` in `recordDecisionOutcome` | whole file | newest 16 MiB |
| decision journal in the intervention policy | whole file | newest 8 MiB (2 MiB inline, floor 1 MiB) |
| policy training, per log | 64 MiB, 500,000 entries | 8 MiB, 50,000 entries (2 MiB, 5,000 inline outside strict mode) |
| executable hash of the called binary | always | only when the gate's `when` is true |

Reports and the dashboard keep `readDecisionLog`'s 128 MiB default; no hook path uses it.

**Fail open on time**: when a hook has not answered inside its budget (`THUMBGATE_HOOK_BUDGET_MS`, 4000 ms; `THUMBGATE_CURSOR_MCP_BUDGET_MS`, 5000 ms), the hard-block floor decides alone and anything else is allowed with a `TIMEOUT` line in `blocks.log` (`scripts/gate-check-core.js`, `scripts/cursor-shell-gate.js`). This is intentional and stays. The exception is a timeout in strict mode or for a change to the agent's own config, which denies (`timeoutMustDeny` in `scripts/read-only-fast-path.js`); that is how a slow hook blocked PR-write commands in the report.

## Problem

Field report, 8 Dec 2026 (an agent running on the owner's Mac, relayed by the owner): 1,310 `cursor-mcp-budget` timeouts from 6 to 8 Dec, so most checks failed open under load, and the same timeout blocked PR-write commands. The Mac's `~/.thumbgate` was 11 GB. An earlier fix (4 Dec) raised the MCP budget from 2500 to 5000 ms; the timeouts continued because the work grows with the store, so a bigger budget only delays the cliff.

Measured on this repository (one `gate-check` for `node build.js --prod`, a store file of 40 MB, one warm run after one discarded run, baseline 335 ms with an empty store; the figures vary by about 10 percent between runs):

| Store file at 40 MB (80 MB for memory-log) | Call time before | Why |
| --- | --- | --- |
| `feedback-log.jsonl` | 5,470 ms | `trainAndPersistInterventionPolicy` retrains inside the hook and reads 64 MiB of each log |
| `diagnostic-log.jsonl` | 2,150 ms | same retrain |
| `audit-trail.jsonl` | 1,670 ms | same retrain |
| `decision-journal.jsonl` | 850 ms | `readDecisionLog` reads the whole file, twice |
| `recent-commands.jsonl` | 620 ms | `readRows` reads the whole file to keep 60 rows |
| `memory-log.jsonl` (80 MB) | 737 ms | `buildRecentCorrectiveActionsContext` reads and splits the whole file on every call, even when lessons are skipped |

A separate cost with no growth: `computeExecutableHash` reads the whole `node` binary (123 MB) to SHA-256 it on every `node ...` command, because the gate `blocked-npx-content` has `pattern: ".*"` plus `executable_hash`, and the in-memory cache never hits across processes.

## Goals and non-goals

Goals: (1) no hook call reads a store file in full or a window over 16 MiB, whatever the store's size; (2) the cost of a call stops growing with the store: a whole `gate-check` call for `node build.js --prod` with 19 logs at 20 MiB each took 827 ms (one run, `BIGSTORE_TIMING=1` prints it) against a 335 ms empty-store baseline, and the per-file figures below show the earlier cost; neither the 11 GB case nor two store sizes side by side was run, so flatness is argued from the caps, not proven; (3) a test fails when a per-call reader reads one of the 19 listed logs whole in a `gate-check` of two Bash commands. It does not discover new log names, does not run Edit, Write, MCP, Cursor or thumbs-down capture paths, and cannot fail on a window over 16 MiB for a file under 16 MiB; the 16 MiB cap is checked by reading the code.

Non-goals: changing a declarative gate's verdict (the `matchGate` change is verdict-neutral and tested), the fail-open rule, or the budgets; deleting data (retention and compaction ship separately, in their own change); making the policy retrain smarter. One verdict-relevant change is accepted on purpose and is named in Risks: the learned intervention policy trains on a smaller window.

## Plan

1. **`scripts/tail-lines.js` (new)**: `tailLines(file, { maxBytes })` opens the file, reads only the last `maxBytes`, drops a cut first line and returns complete lines. A missing or empty file returns `[]`.
2. **`scripts/gates-engine.js`**: `buildRecentCorrectiveActionsContext` reads `memory-log.jsonl` with `tailLines(..., 1 MiB)` instead of `readFileSync`. It still walks from the newest line and keeps the last three entries from the last 24 hours, so output is unchanged unless the newest three qualifying entries lie before the last 1 MiB (a qualifying entry that far back sits behind roughly 1 MiB of newer lines, about 1,000 entries at the 1 KB typical size).
3. **`scripts/gates-engine.js`**: `matchGate` checks a gate's own `when` clause before it hashes an executable. `blocked-npx-content` only applies when the `THUMBGATE_DELEGATION_MODE` constraint is on (an entry in the constraints file read by `loadConstraints`, not an environment variable), but the caller evaluated `when` after `matchGate` had already hashed the binary, so every `node ...` command read 123 MB. The verdict is identical, since the gate applies only when both the hash and the `when` clause hold. No cache is added: an on-disk hash cache was considered and rejected in review (see Alternatives).
4. **`scripts/decision-journal.js`**: `readDecisionLog` takes `maxBytes` (default 128 MiB, under the string limit that made whole-file reads throw). `recordDecisionOutcome` and the intervention policy, both reachable from a hook call, pass 16 MiB and 1 MiB or more respectively. Reports and the dashboard keep their full history up to 128 MiB, so their outputs are unchanged for stores under that size.
5. **`scripts/recent-commands.js`**: `readRows` reads the newest 64 KiB (the 60 kept rows are at most 400 characters of command plus about 60 of JSON each, under 28 KiB for ordinary commands; heavy JSON escaping can exceed 64 KiB, in which case the oldest rows are lost and `recordCommand`'s existing 60-row rewrite makes that permanent, with no gate verdict effect).
6. **`scripts/intervention-policy.js`** and **`scripts/audit-trail.js`** (one argument, the small window, at its single `trainAndPersistInterventionPolicy` call): the default training window drops from 64 MiB and 500,000 entries per log to 8 MiB and 50,000 (`THUMBGATE_POLICY_TRAIN_MB` widens it for a person who retrains by hand), and refreshes that run inside a hook call (`getInterventionRecommendation` bootstrap, `scripts/audit-trail.js` staleness refresh) use 2 MiB and 5,000 entries.
7. **Test `tests/big-store-hook.test.js`**: fills 19 store files at 20 MB (every log name the hook paths touch, plus extra log names), preloads wrappers for `fs.readFileSync`, `fs.readFile`, `fs.promises.readFile` and `fs.readSync` into the `gate-check` process and fails if any store file larger than 4 MB is read in full or any read window exceeds 16 MB. A reader built on `createReadStream` is not covered (stated in the test). It also covers `tailLines`, including a window that starts on a line boundary.
8. **`tailLines`** keeps the first line of the window when the byte before it is a newline, and drops it only when it was cut.

Verified after steps 1 to 6: 40 MB `feedback-log.jsonl` 5,470 ms down to 797 ms (baseline 335 ms); `diagnostic-log.jsonl` 2,150 to 794 ms; `audit-trail.jsonl` 1,670 to 734 ms; `decision-journal.jsonl` 850 to 517 ms; `recent-commands.jsonl` 620 to 360 ms; `memory-log.jsonl` 737 to 338 ms.

## Alternatives considered

- **Raise the timeout again**: rejected. It was tried on 4 Dec (2500 to 5000 ms) and the timeouts kept coming; the work grows with the store.
- **Compact or delete the store only**: needed, but a person who never runs it still hits the cliff. Compaction ships separately and makes this change a safety net rather than the only defence.
- **Run the policy retrain in a detached background process**: better latency, but a new process model inside a hook, with locking and lifetime questions. The smaller inline window is enough to keep the call flat; a background retrain can follow.
- **An on-disk cache of executable hashes** (first draft): rejected by the adversarial review. A forged entry makes `blocked-npx-content` compare against a wrong hash, and `.thumbgate/cache/exe-hash.json` is not covered by `self-protect-config`; mtime and size can be restored by an attacker. Reordering the `when` check removes the cost in the default mode with no new state.
- **Index or sidecar summary files** (a rolling `recent.json` written at append time): O(1) reads without tail heuristics, but a new file to keep consistent with every writer; the tail read needs no writer change. Possible follow-up.
- **Drop `executable_hash` from `blocked-npx-content`**: rejected; it is a deliberate supply-chain control that survives renamed binaries.
- **Cache the hash only in memory**: already present and useless, since each hook call is a new process.

## Files

- `scripts/tail-lines.js` (new)
- `scripts/gates-engine.js` (protected: gate logic)
- `scripts/decision-journal.js`
- `scripts/recent-commands.js`
- `scripts/intervention-policy.js`
- `scripts/audit-trail.js` (passes the small window)
- `tests/big-store-hook.test.js` (new)
- `package.json` (files list, test script), `tests/package-boundary.test.js`, `tests/public-bundle-ratchet.test.js`, `tests/public-core-boundary.test.js` (one new shipped file)
- `.changeset/hook-cost-flat.md`

## Risks and accepted trade-offs

- A learned policy trained on 8 MiB of recent history instead of 64 MiB may differ from one trained on everything. It is already advisory in warn-by-default mode, and the training window is a knob.
- With the `THUMBGATE_DELEGATION_MODE` constraint on, the executable is still hashed in full on each `node ...` call (about 100 ms warm for node); the default mode no longer pays it.
- The learned policy influences the sentinel's risk score, so a policy trained on 8 MiB can score a call differently from one trained on 64 MiB. In the default posture the sentinel warns; strict mode can deny on a high score. This is a possible verdict change for strict-mode users with more than 8 MiB of history; Strict mode (`THUMBGATE_STRICT_ENFORCEMENT=1` or live governance) therefore keeps the standard 8 MiB window on the audit-trail refresh, but the first-use bootstrap still uses the small window. Eviction of older thumbs-down from the small window is expected within minutes under normal use, with no attacker needed, and a lost policy can turn a strict-mode deny into an allow. `THUMBGATE_POLICY_TRAIN_MB`, which must be set in the hook's own environment (Claude Code or Cursor settings, not only a terminal), when set, now also overrides the small windows the hook path asks for, so it restores the old window (64 MiB and 500,000 entries per log) when set to at least the old size; the knob also overrides the entry cap, and a test covers the hook-path retrain. Set above 16, it also lifts goal 1 for that retrain, by choice. On the hook path the window is 2 MiB and 5,000 entries, because the audit log gets a row per call and older thumbs-down evidence can fall out of it; if fewer than the minimum examples fit, the learned recommendation switches off (`insufficient_training_examples`) and the sentinel scores without it. That is the intended direction: a hook call must not scan history, and the default posture only warns.
- `tailLines` returns nothing when the newest line alone is longer than the window, and swallows read errors as an empty result. A hook then sees no recent entries instead of an error, and `recordCommand` then rewrites `recent-commands.jsonl` from that empty read (it did so before on a read error too); I did not verify a writer-side line cap; a test pins the reader behaviour.
- Eviction: a process that can append to the logs could push older entries out of a window by volume. I did not verify that these logs are write-protected from an agent, so none is assumed: the audit chain detects edits and deletions but not eviction by volume, and the windows only feed reminders and a risk score, never the hard-block floor (the learned score reaches a deny through the sentinel in strict mode, the case named above, not through the floor). That residual risk is accepted.
- Timing is measured per file at 40 MB and through `gate-check`; the Cursor shell and MCP hooks call the same gate engine and are not timed separately here. The 11 GB case is reasoned from the caps, not run.
- Other readers (the agent registry, observed agents, the Cursor transcript) did not read a store file in full on a Bash `gate-check` in the test; they are not claimed fixed for other tools.
- The `memory-log` tail can miss a 24-hour entry that is more than 1 MiB from the end; that entry is a reminder, not a block.

## Test plan

`node --test tests/big-store-hook.test.js` (new), the existing tests for the intervention policy, audit trail, decision journal and recent commands, plus `tests/field-report-regression.test.js` and `tests/cli.test.js`, run without edits and pass.


Strict mode was not timed: its audit-trail refresh trains on 8 MiB inline, and a slow strict call denies on timeout (`timeoutMustDeny`), so this stays unproven until measured. `BIGSTORE_TIMING=1 node --test tests/big-store-hook.test.js` prints the timings quoted above.

<!-- design-review
verdict: GO
doc_sha256: 38d03ba3171fe0efe777d0959d257257c12763ab09935548bb353a84837104b6
author_run: session_01XTbxEYpLhDvaBYh8n6ddwj
stamped_at: 2026-12-08T19:27:01Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-08-hook-cost-flat-as-store-grows/comprehension.md
report_sha256 comprehension: 2eaa38b977f718e254a86996d979ffb194b441a9c02ff20b72b137bcca3d062c
review adversarial: docs/designs/reviews/2026-12-08-hook-cost-flat-as-store-grows/adversarial.md
report_sha256 adversarial: cf2c0f3bbf2d58e3307fbcf429620ccb49d5d88e11963472b9c631d3c725eb72
review readiness: docs/designs/reviews/2026-12-08-hook-cost-flat-as-store-grows/readiness.md
report_sha256 readiness: 64ba0f60d429b0ec8cec1e5d36d7d45ab7cbc6ea38b4e3ffc933e818f0c1bb33
-->
