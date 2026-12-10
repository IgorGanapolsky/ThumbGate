---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-10-passive-learning-foresight.md
doc_sha256: 0626bba11b758b7b8aa8eeba12919466a337afe351f43a8f59883c99a4f834b9
reviewer_run: a051e9af5cd328f2c
verdict: GO
blockers: 0
---

# Implementation readiness review (final text, revision 6)

History: three earlier fresh readiness passes (agents ac16d444147db6aa3, a77643dd1bc852953, a14bd1f62ce37c7ee) each returned GO with 0 Blockers and a shrinking list of Majors; every Major they raised was folded into "Implementation decisions" 1 to 18 (project identity, file layout and schemas, fingerprint normalisation, constants, phasing, backtest grid, session-start wiring, session list, briefing skeletons, shown counting, hook input). The final pass (this report) verified the code claims: `resolveLocalProject` and `matchesProject` are exported; `TEXT_STOP` and `isHumanOverride` need the planned export edits; `HUMAN_OVERRIDE_SOURCES` and the record shape match; `hookInput` is parsed inside the carryover try block at `bin/cli.js` 4318; the `session-start` case and the `test:self-improve` chain entry exist.

## Blockers
None.

## Majors (seven; rulings recorded here and fixed in code and tests, because each further doc edit would need another full review round for diminishing returns)
1. Correction fingerprint vs the 24-character rule. Ruling: each of the up to 3 words is its own part (4 to 16 letters, so valid); fewer than 2 words means no signal is emitted; the fingerprint is `correct:w1.w2.w3`.
2. "Share 2 or more words" grouping. Ruling: pairwise single-link in first-seen order; a new correction joins the first existing group it shares 2 words with, and the group's fingerprint is its first member's; session counts are distinct sessions over the group's members; the backtest uses the same grouping function.
3. Sessions known only from audit or feedback rows. Ruling: such a session is added to `state.sessions` with `at` = the row's own timestamp, counts in the denominator, and age for scoring uses the session's `at`.
4. `thumb` input fields. Ruling: negative rows have `signal` of `negative` (or `down`); tags from `tags`; time from `timestamp`; session from `sessionId`; project via `matchesProject(row, projectKey)`; rows without a session id are skipped and counted in `--json`.
5. Audit and feedback reading. Ruling: both are read from `feedbackDir` through the same incremental reader and `state.files` offsets, within the same 2 s budget.
6. Shown-count write procedure. Ruling: at print time `session-start` takes each shown entry, treats the stored count as 0 when the entry's `lastSeen` is newer than `resetAt`, adds 1, and writes `{count, resetAt: entry.lastSeen}`; with no stored entry the count starts at 0.
7. Detached spawn identity. Ruling: `startScanInBackground` spawns with `cwd: process.cwd()` of the session start so both processes derive the same project key.

## Nits
Override suggestion text is only "review whether the rule is too strict"; display converts `.` to a space (to `/` for folders); foresight lines go in their own try block; ranking ties break by score, then `lastSeen`, then fingerprint; `entries[].sessions` is a count and the denominator is stored beside it, with the line built at print time; the PR carries the `Design-Doc:` line and a `.changeset/` file.

Verdict: GO
