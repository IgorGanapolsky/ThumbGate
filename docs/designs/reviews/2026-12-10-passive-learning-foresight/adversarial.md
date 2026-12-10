---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-10-passive-learning-foresight.md
doc_sha256: c9bdd339d1365974a74d38595de561c0678d46f0b40245f6d6dd146093f94fcc
reviewer_run: a339616c19afbf68c
verdict: GO
blockers: 0
---

# Adversarial design review, round 2 (reviewed revision 2, hash above)

History: round 1 (agent a22672f4a2207ba81, reviewing revision 1, hash 1994a701...) returned NO-GO with Blockers B1 (backtest cannot support the comparison or the planned claim: selection bias, unfair thumbs-only arm, red tests in test-first work, contaminated history, low power) and B2 (persistent prompt-injection and privacy channel through stored summaries and unspecified lesson text) plus Majors on audit scoping and null session ids, override semantics, auto-lesson separation and the statusbar, incremental reading and the time budget, concurrency, transcript-folder naming, and thin alternatives. Revision 2 removed stored text (classes and counts only), redesigned the backtest, scoped audit rows, added the incremental reader, lock and retention, and rewrote alternatives and risks. Round 2 below.

## Blockers
None.

## Major (all resolved in revision 3)
- M1 Lesson injection claim wrong: `createLesson` writes only `lessons.jsonl` and `recent-lesson.json`; injection reads `memory-log.jsonl`. Resolved: no lessons created in this change (section 5).
- M2 `auto-promote-gates` isolation true for the wrong reason (it reads `feedback-log.jsonl`; non-human rows still count toward warn and block). `self-improve.js` never reads lessons. Resolved: no write to either store; a test feeds passive rows to `auto-promote-gates` and asserts no gate.
- M3 `TEXT_STOP` and `HUMAN_OVERRIDE_SOURCES` not exported; audit rows may lack `sessionId`. Resolved: export edits listed in Files; `isHumanOverride(row)` added; rows without a session id are skipped and counted in `--json`.
- M4 Person-typed channel for correction words not closed (sidechain, isMeta, system-reminder, command expansions, pasted content). Resolved: those events excluded, words `^[a-z]{4,16}$`, `containsSecret` check, hostile-event tests.
- M5 Transcript shapes asserted not evidenced; "structured non-zero exit" does not exist. Resolved: dropped; shapes verified against real transcripts during implementation and fixtures record the Claude Code version.
- M6 Backtest structurally biased (thumbs-only loses by construction, qualify rule advantages arm a, low minimums, wrong interval). Resolved: per-universe scoring plus union view, cluster bootstrap, minimums 20 sessions / 30 repeats, first run descriptive.
- M7 Per-project scoping conflicts with single global state files. Resolved: files under `passive/<key>/` per repository root; two-project test.

## Nits
Retirement and reset on an append-only store (moot: no lesson store writes); revert signal noisy (reported separately); latency test scope (clarified); Pillar 2 inside this doc (trimmed to an outline, built later under its own review).

Verdict: GO
