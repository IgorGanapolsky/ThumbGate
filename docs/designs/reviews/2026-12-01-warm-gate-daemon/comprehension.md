---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-01-warm-gate-daemon.md
doc_sha256: c065f30272c9d1d432ea5a12a5c0a9400185b2ce85fe3c15abee4e1b24d8131e
reviewer_run: subagent:ad2440da620c82c39
verdict: GO
blockers: 0
---

# Comprehension review (Goldfish)

Persona `vendor/elephant-goldfish-model/agents/comprehension.md`. A new subagent of type `egm-comprehension`, given only the persona and the doc (revision 1, doc_sha256 c065f302…). It was told to disregard injected project instructions.

Reviewer's summary: every section could be paraphrased; no section is a Blocker. The design adds an opt-in daemon that keeps the gate engine loaded and serves verdicts over a per-user Unix socket (one per code version and environment context, cold fallback on any failure), a verdict-diff harness over a 39-call corpus with text-free fingerprints, and a latency bench. Gate logic is unchanged and default-on is left to a later PR.

## Findings: 0 Blockers, 4 Majors, 7 Nits

| # | Severity | Finding | Resolution |
| --- | --- | --- | --- |
| 1 | Major | "Byte-identical" (Goals) contradicts "paths are normalized before comparing" (harness). Say which fields are normalized and why that still counts as identical. | Fixed in revision 2: Goals and harness now say the comparison is byte-identical after replacing the two sandbox roots with placeholders, and why (each side runs in its own sandbox). |
| 2 | Major | The doc never says what a verdict contains, so "decision vs only context differs" is unclear. | Fixed: harness section defines the hook output (`hookSpecificOutput.permissionDecision` plus reason/`additionalContext` text) and what each fingerprint field means. |
| 3 | Major | "Learned lesson check", "proven lesson check" and `PROVEN_LESSON_GATE_IDS` are undefined. | Fixed: a Background paragraph defines lesson checks (`.thumbgate/lesson-checks.json`), "proven", and the in-process set. |
| 4 | Major | Runtime auto-update check and hook timing: what they do and whether they can change verdicts. | Fixed: both are described as bookkeeping after the verdict is computed (a 24 h npm version check and a timing log line), and neither feeds the verdict. |
| 5 | Nit | Corpus categories (warn budgets, self-protection, MCP merges) undefined. | Fixed: one phrase each. |
| 6 | Nit | Which values of `THUMBGATE_GATE_DAEMON` enable it; which module is the one `require`. | Fixed: `1`, `true`, `on`, `yes` (case-insensitive); the module is `scripts/gate-daemon-client.js`. |
| 7 | Nit | How the daemon is launched and its process name. | Fixed: detached child of the client, `process.title` `thumbgate-gate-daemon`. |
| 8 | Nit | When can a context mismatch happen? | Fixed: only for a hand-written or misrouted request (a client always picks the socket from its own context); it is defence in depth. |
| 9 | Nit | "Slow (3 s)" reads as expected latency; state worst case. | Fixed: 3 s client timeout; worst case is 3 s plus the cold path. |
| 10 | Nit | "Ship gate content scan" and `needs-igor` undefined. | Fixed: linked to `config/ship-policy.json` with one line. |
| 11 | Nit | Elephant/Goldfish defined only by link. | Fixed: one line in the status note. |
