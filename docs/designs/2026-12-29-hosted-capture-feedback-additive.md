# Add-only `capture_feedback` on the hosted connector

Status: design only, not built. Requested by Igor (voice, 2026-12-28): users should be able to choose "Allow always" for ThumbGate and stop being asked.

## Problem

Anthropic's connector docs say a tool marked read-only can run without a prompt each time and a tool marked destructive always prompts. PR 7131 made the hosted `prevention_rules` tool read-only. The hosted `capture_feedback` tool is still served as `destructiveHint:true`, so a person who gives feedback keeps being asked.

That label is true today. In `captureFeedback` (`scripts/feedback-loop.js`), when a new lesson matches an earlier one, `mergeIntoExisting` (`scripts/lesson-synthesis.js`) rewrites the earlier row in place: it raises `occurrences`, sets `lastUpdated`, appends to `mergedFeedbackIds`, takes the larger `strength`, and for an identical lesson replaces `content` when the new text is longer. `upsertLesson` (`scripts/lesson-db.js`) also runs `UPDATE lessons SET importance/strength` on a duplicate. The label must stay true, so it can only change if the behaviour changes first.

What we do not know: whether the milder label helps at all. Reports (not Anthropic docs) say claude.ai web keeps "Always allow" for a write tool that is not destructive, Claude Desktop chat shows only "Allow once", and saved choices are not always honoured. So the design must be small, switchable and reversible.

## Goals and non-goals

- Goal: on the hosted connector only, `capture_feedback` never changes or removes anything a person or agent wrote, and is then served with `destructiveHint:false`.
- Goal: the label and the behaviour switch together, from one flag, so they cannot drift.
- Non-goal: change local CLI, hook or stdio capture. They keep today's merge.
- Non-goal: change any hint on any other tool, or any self-protection or approval gate.
- Non-goal: claim the label removes the prompt. That is the app's decision.

## Terms

- Hosted: a call with `callOptions.hosted` set in `adapters/mcp/server-stdio.js` (server name `mcp-http`).
- User data: `feedback-log.jsonl`, `memory-log.jsonl`, `memory-repeats.jsonl` (new), `synthesized-rules.jsonl`, `rejected-rules.jsonl`, the lessons table, the vector store.
- Derived data: `feedback-summary.json` (counters) and the capture marker file. Both can be rebuilt from user data.
- Repeat: a new capture that `findSimilarLesson` matches to an earlier lesson.

## Plan

Smallest version, "repeat ledger". Behind one flag `THUMBGATE_HOSTED_CAPTURE_ADDITIVE=1` (default off):

1. In the similar-lesson branch of `captureFeedback`, when the call is hosted and the flag is on, do not call `mergeIntoExisting`. Instead append one line to a new file `memory-repeats.jsonl`: `{ id, ofId, feedbackId, ts, strength }`. The earlier row in `memory-log.jsonl` is left byte for byte as it was. A merely similar (not identical) lesson already becomes its own row with `similarToId`; that path stays, minus the count bump of the earlier row.
2. The count that auto-promotion needs is derived at that one place: `occurrences = earlier.occurrences + number of lines in memory-repeats.jsonl with ofId = earlier.id`. `shouldAutoPromote` receives that derived row. Promotion appends to `synthesized-rules.jsonl` or `rejected-rules.jsonl`, which already only appends.
3. In `upsertLesson`, when the same flag is on and a duplicate is found, skip the `UPDATE` of importance and strength. The strength is recorded in the repeat line instead.
4. The vector store call `upsertFeedback` keeps running. It writes under the new feedback id, so it adds a row.
5. `hostedToolSpec` in `src/api/server.js` serves `capture_feedback` with `destructiveHint:false` only when the same flag is on. Flag off means today's label and today's merge.

Is a derived count honestly "additive"? The spec text says `destructiveHint:false` means the tool performs only additive updates. Every write in steps 1 to 4 adds a line or a row. The count is computed from the added lines when read, and nothing is updated. The one remaining overwrite is derived data: `saveSummary` rewrites `feedback-summary.json` on every capture, including for a brand new lesson, and the marker file is rewritten. Neither holds anything a person wrote, and both are rebuilt from the logs. We call this additive with respect to user data and say so in the tool description. This is a judgement call, listed under Accepted trade-offs.

What a reader sees: the 60-odd readers of `memory-log.jsonl` still see the earlier lesson with its old `occurrences`, so dashboards and ranking undercount a repeated lesson on hosted. Promotion is correct because it uses the derived count. A later step can add a read-time overlay to the three hosted read tools only; it is not part of this change.

Existing lessons: no migration. Rows merged before the flag keep their counts. Repeats captured after the flag add up on top of them.

Rollback: unset the flag. The label and the behaviour both return to today's. `memory-repeats.jsonl` is then ignored, and nothing else reads it. A deploy picks the change up (Railway, daily 07:17 UTC), with no npm release.

Label test before building: the cheap test is a throwaway MCP server with one tool that writes a line and is served `readOnlyHint:false, destructiveHint:false`, added as a custom connector in a claude.ai account, to see whether the app offers "Always allow". It must never be the live connector. It cannot be run without Igor: adding a connector changes his account, the app's prompt is only visible in his own apps, and this environment has no way to host a public endpoint at no cost. So this design recommends the probe first, by Igor or by any account holder, and building only if the probe shows a gain on at least the app he uses. The flag lets a build ship dark in the meantime.

## Alternatives

1. Keep it destructive (do nothing). Cheapest. Truthful. Leaves the prompt, which is Igor's complaint.
2. Mark `capture_feedback` non-destructive without changing behaviour. Rejected: the label would be false, and Anthropic's review criteria treat annotations as a safety signal.
3. Rewrite every reader to merge repeat rows on read. Honest and complete, but touches about 67 files and the promotion path. Rejected as the first step; the ledger leaves it open as a later step.
4. Split into two tools, one add-only `capture_feedback` and one `merge_lessons` that is destructive and runs off the connector. Clean labels, but changes the tool list that connectors and the directory listing have been reviewed with. Held in reserve.
5. Stop counting repeats on hosted. Loses auto-promotion, the main use of repeats. Rejected.

## Failure modes

- Repeat file grows without bound. One short line per repeat; the same order of size as `feedback-log.jsonl`. No compaction in this change.
- The count is derived twice (race between two captures). Both lines are appended before either reads, or the second read sees both; at worst promotion fires one capture late. Same as today's read-modify-write, no worse.
- Flag on, but a future change adds an in-place write to the hosted capture path. The invariant test (below) fails.
- Label served on while behaviour is off. Both read the same flag in one helper, and a test checks the pair.

## Accepted trade-offs

- Derived summary and marker are overwritten on each capture. Judged non-destructive because no written content is lost.
- Hosted dashboards undercount repeats until the optional read-time overlay.
- The label may not remove the prompt in some apps.

## Files

- `scripts/hosted-repeat-ledger.js` (new): `repeatsEnabled()`, `appendRepeat()`, `countRepeats()`; the single flag helper.
- `scripts/feedback-loop.js`: the similar-lesson branch of `captureFeedback`; pass the hosted option through.
- `scripts/lesson-synthesis.js`: no change expected; `mergeIntoExisting` is simply not called on the hosted path.
- `scripts/lesson-db.js`: `upsertLessonInTransaction`, skip the duplicate `UPDATE` when additive.
- `adapters/mcp/server-stdio.js`: the `capture_feedback` case, pass `callOptions.hosted` to capture.
- `src/api/server.js`: `hostedToolSpec`, serve `destructiveHint:false` for `capture_feedback` when the flag is on.
- `tests/hosted-capture-additive.test.js` (new): invariant and label-pair tests.
- `tests/mcp-tool-annotations.test.js`: label follows the flag.
- `.changeset/hosted-capture-additive.md` (new): patch changeset.

## Detailed Implementation Plan

1. `scripts/hosted-repeat-ledger.js`: export `repeatsEnabled(env)` returning true only when `THUMBGATE_HOSTED_CAPTURE_ADDITIVE === '1'`; `appendRepeat(dir, line)` using the existing `appendJSONL`; `countRepeats(dir, ofId)` reading the file (missing file means 0).
2. `captureFeedback`: accept `options.hosted`. In the similar branch, `if (options.hosted && repeatsEnabled())`: for an identical match call `appendRepeat`, build `derived = { ...similar.match, occurrences: similar.match.occurrences + countRepeats(...) }` and use it for `shouldAutoPromote`, `synthesizePreventionRule`, `proposeBlock` and the `synthesisResult`; do not call `mergeIntoExisting`. For a merely similar match keep the own-row append and skip the count bump. Else the old path is unchanged.
3. `upsertLessonInTransaction`: take `options.additive`; in the duplicate branch return null before the two `UPDATE`s.
4. `server-stdio.js`: pass `hosted: callOptions.hosted` into capture.
5. `hostedToolSpec`: when `repeatsEnabled()`, return the capture spec with `destructiveHint:false`, `readOnlyHint:false`, `idempotentHint:false`, `writeRiskTier` unchanged apart from a description sentence saying repeats are recorded as new lines and earlier lessons are not changed.
6. Tests. (a) Invariant: capture a lesson, then an identical repeat, on hosted with the flag; every user-data file that existed before the repeat is a byte prefix of itself after it; `memory-repeats.jsonl` gained one line; the derived files are the only ones rewritten and are listed in the test. (b) Promotion: three captures promote exactly as the merge path does. (c) Flag off: behaviour and label equal today's (existing tests). (d) Label pair: flag on gives `destructiveHint:false` and the invariant holds; flag off gives `true`. (e) Local call with the flag on still merges.
7. Ship dark (flag off), run the label probe, then turn the flag on in Railway only if the probe shows a gain. Verify live by the `/mcp` tools/list annotations and one hosted capture, before saying live.

Size estimate: under 120 changed lines with tests, so the design review applies (gate logic, 20+ lines).

## Limits

This is a design, not code. The label's benefit is unproven and cannot be tested from this environment. No tool was changed by writing this doc.
