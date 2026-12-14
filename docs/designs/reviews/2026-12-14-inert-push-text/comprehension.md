---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-14-inert-push-text.md
doc_sha256: ba1dc431ab38351cefbc3b5bfea99491482db8f6a90db6da1365e78dcf81aa00
reviewer_run: a4d9ad49e37022faf
verdict: GO
blockers: 0
---

Reviewed revision 1 (the first committed text). Findings, copied from the reviewer's report.

**What this proposes (reviewer's paraphrase).** Fix a false positive: ThumbGate's push gates (`force-push`, `deploy-force-push-main`, `push-without-thread-check`) and `workflow-sentinel` block commands that only mention `git push --force` as text. The fix is a predicate, `isInertGitPushText`, in `scripts/gates-engine.js` that strips heredoc bodies feeding non-interpreters and blanks quoted text in text-only commands, applied in `matchGate`, the blocking-floor matcher, a sentinel wrapper and `canonicalRetryInput`. Errors fall back to the old matching.

**Blocker.** None found. The reviewer could paraphrase every section.

**Major.**
1. Undefined project terms in Plan and Implementation: `workflow-sentinel`, `evaluateWorkflowSentinel`, "blocking floor", "posture rules", "hard-block list", `canonicalRetryInput`, `matchGate`, `patternMatchesCommand`, `splitSelfProtectShellSegments`. A short glossary or pipeline description is needed.
2. Unclear which of the three push gates are hard blocks and which only warn; matters for judging a bypass.
3. Heredoc scope vague: how interpreters are identified, and what happens with `cat <<EOF | bash` or `bash <<EOF`. Risks did not mention heredoc bypass.
4. Quote-blanking edge cases not specified (`$'..'`, unquoted text, `&&` and `|` handling by the splitter).
5. Verification thin: no concrete list of still-blocked cases.

**Nit.** Status line has no date or reviewer list; the field report has no link; reproduction cases do not say which gate hit which case; "source" of a gate unexplained; "learned rule mutation code" undefined; Alternative 4 "rejected for now" without a trigger; "read or annotate" loose; the reason `rm -rf` mentions are out of scope not explained; the `gh api -f` sentence in Risks unclear.

Verdict: GO

## Resolution

Revision 5 of the doc was rewritten after the adversarial rounds. It adds the pipeline and gate-source glossary and states which gate is a hard block (Major 1, 2), removes the quote-blanking design entirely so Majors 3 and 4 no longer apply (heredoc scope is now an exact header regex with explicit exclusions), links the field report file, drops the `gh api` sentence, and names concrete still-blocked cases in `tests/force-push-inert-text.test.js` (Major 5). The first-revision nits on quote cleaning and `gh`/git subcommands no longer apply.

## Revision 6 round (run a4d9ad49e37022faf, read the text with hash ba1dc431...)

Verdict GO, 0 Blockers, 9 Majors, all comprehension gaps. Findings: canonical retry and sentinel not explained (1, 2); "blocking-floor matcher" undefined (3); item 0 scope (4); the environment guard reads the gate process, not the command shell (5); malformed punctuation in Plan item 1 (6); "blank" undefined (7); no test list (8); dense history line (9).

Resolution: findings 4, 5, 6 and 7 are addressed in the final text (item 0 states the heredoc must be line 1, fail-closed PATH, punctuation, closing-line rule). 1, 2, 3, 8 and 9 are accepted: the doc is a gate change reviewed by people who know the engine, and the history is kept because it explains the narrow design. They are not fixed.
