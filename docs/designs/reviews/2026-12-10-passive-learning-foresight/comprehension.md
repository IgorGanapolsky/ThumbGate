---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-10-passive-learning-foresight.md
doc_sha256: 1994a701bc123c67641026efdb621d448b7c6c4c7efb979e217a8685c8bf225f
reviewer_run: a990cfd20cabb2670
verdict: GO
blockers: 0
---

# Comprehension review (naive reader), revision 1 of the doc

Summary of what the reviewer understood: ThumbGate would learn from session outcomes without a thumb, scanning the current project's Claude Code transcripts, the audit trail and thumbs for six kinds of events, fingerprinting them, qualifying a fingerprint seen in 2 or more sessions in 30 days, scoring with a 14-day half-life, showing the top 3 at session start, and measuring with a walk-forward backtest, all outside the gate hot path. The reviewer could paraphrase every section.

## Blockers
None.

## Majors (all fixed in revisions 2 and 3)
1. Scan scheduling: where "last scan" time is stored, first-session behaviour, concurrent scans, no lock. Resolved: `finishedAt` in state, first scan shows no lines, `passive-learn.lock`, atomic writes (Plan sections 3 and 6).
2. Lesson text origin, expiry and influence on gate generation. Resolved: no lessons are created in this change; foresight entries are fixed templates, retire after 30 days or 5 unrecurred shows, touch no gate (section 5).
3. "Most salient" words, "specific" tag undefined. Resolved: algorithm and `TEXT_STOP` / `specificTags` named (section 2).
4. Thumbs-only baseline undefined; thin-history claim. Resolved: arms defined per universe plus union view, minimums and "descriptive only" rule (section 7, 8).
5. Undefined project terms (Law 12, feedback folder, Elephant/Goldfish, etc.). Resolved: terms paragraph at the top.
6. Scope: folder naming, worktrees, scoping of audit and feedback logs. Resolved: section 3.

## Nits (addressed where cheap)
Example briefing line added; "window" clarified as a session count; copy files named; rollback and `--reset` defined; revert trigger window defined (20 tool calls); tool-failure matching restricted to `is_error`.

Verdict: GO
