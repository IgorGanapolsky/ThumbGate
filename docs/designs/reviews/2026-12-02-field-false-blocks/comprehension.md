---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-02-field-false-blocks.md
doc_sha256: 9e7673709409d9af09e8a7678e0fe82ca39c1a2728fb92742a24a5cf7e691d10
reviewer_run: subagent:a9ead8017a9dfb039
verdict: GO
blockers: 0
---

Round 2 (naive reader, fresh reviewer) on doc 9e767370: read the doc first, then checked it against staged-secret-gate.js, gates-engine.js, the kill pattern and the three test files. Every section could be paraphrased; no Blockers.

## Majors and resolutions
- M1 "every cause" not true in `stagedByCommandLines` (overwrote one variable): it now collects all causes; only `baseTree()` still drops one, listed in Risks.
- M2 cause format did not cover budget, untracked and 16 MB causes: the doc now lists all four shapes.
- M3 the agent still read "appears to expose secret material": the summary now says "the commit could not be checked for secrets" when the unfinished scan is the only finding; the doc quotes the whole message.
- M4 new refusals for `~user`, glob and brace folders had no justification and wrong (retry) advice: "folder missing" now gets literal-path advice and no retry advice; Plan says why the refusal is on purpose; Risks lists it with the workaround.
- M5 the budget covers git calls only: the doc says so and why file reads stay bounded (500 files, 16 MB each).
- M6 the time-out numbers did not reconcile: corrected to up to 6 calls per commit; one call still stops at 10 s, so Cursor is no worse; the code comment and Risks agree.

## Nits
Review-process terms linked to the skill; `prove-blocks --warn` and warn mode explained; the gate's purpose stated where first named; the setting given in milliseconds with an example; the budget paragraph split; the diagnostic log named; the throw-lets-through behaviour stated; a nested `$(` example; the `$` lookahead explained; `test:feedback-reward` explained; why read-only git takes `index.lock` explained.

# Round 1

Comprehension review (persona agents/comprehension.md, REVIEW mode). Read the doc only, no code.

Summary as understood: the commit secret scan turns off fsmonitor and untracked cache, raises its limit from 10 s to 30 s, retries once from a resolved real path when git cannot start, and treats "still cannot start" as not incomplete; every remaining refusal names its cause. The first alternative of self-protect-kill is replaced so it cannot run past `;`, `&`, `|` or a newline but still matches a target inside `$(...)` or backticks, without exponential backtracking.

## Major

1. What the commit gate is and when it runs: "commit gate", "secret-exfiltration guard", "the hook", "main secret guard" are not related to each other; whether the scan is a pre-tool hook or a git pre-commit hook is not said, and the safety argument depends on it. Resolution: added "How the scan runs today".
2. What `{ ok: false, incomplete: false }` does to the commit is not stated. Resolution: stated (the guard has no finding, the call is allowed, nothing is recorded as a refusal).
3. Warn or block for self-protect-kill is unclear (title says false blocks, text says warns). Resolution: stated (the gate's action is block; on the reported machine it was in warn mode, which is why it showed as a warning); title kept since the default action is block.
4. Why the realpath retry works, and why "always realpath" was rejected, is vague. Resolution: explained with an example.

## Nit

5. 16 MB file limit vs "over 16 MB of changes" (ENOBUFS output buffer). Resolution: clarified both.
6. Why untracked files are scanned (`git add -A && git commit`). Resolution: one clause added.
7. PR #5626 cited without link or summary. Resolution: linked and summarised.
8. Regex line breaks ambiguous. Resolution: stated the parts are joined with no whitespace.
9. No-backtracking claim not shown. Resolution: explained (argument loop excludes `$` and backtick from single characters; the second branch only starts where the loop stops) and pointed to the timing test.
10. Test lists not spelled out. Resolution: test files named as the definitive list.
11. Mapping of fixes to the two suspected causes. Resolution: one sentence added.

Verdict: GO. Blockers: 0.
