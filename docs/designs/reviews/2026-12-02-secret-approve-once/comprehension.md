---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-02-secret-approve-once.md
doc_sha256: face4e27872ae316aa42ce238b0e19a632f5263a6cabb4ab34694ea241e6dd22
reviewer_run: subagent:a36262f49a0812111
verdict: GO
blockers: 0
---

# Comprehension review (Goldfish), round 5

Persona: `vendor/elephant-goldfish-model/agents/comprehension.md`. Each round was a fresh reader of the doc only (no
code).

- Round 1 (draft 1, subagent:ae7d49ded1f051af2): GO with 6 Majors; resolved in draft 2.
- Round 2 (draft 2, subagent:a95f612bf65b1e6c1): NO-GO (plain-hash brute force); resolved with salted scrypt.
- Round 3 (draft 3, subagent:a4b3bb3cb52fcde95): GO; transcript exception, lockout, actors, glossary resolved.
- Round 4 (draft 8, subagent:a38caf56400bc67f5): NO-GO. Blocker: two audit `source` values. Resolved in draft 9:
  two named records (override records and the gate's decision record). Majors resolved: `gate-check` and
  `thumbgate_host` defined; repeat-after-deny described once; the twin pass needs the same fingerprint; masking rules
  in order with the character class; a wrong-form prompt with a live code cancels it.
- Round 5 (draft 9, this report's hash): GO, no Blockers.

## Round 5 findings and resolution (draft 10)

- **Major 1: "session id" undefined.** Resolved: glossary defines it (`session_id` in Claude Code,
  `conversation_id` in Cursor); the gate-check-by-hand denial-of-service line was removed (an entry noted with a
  session id is used only by a call carrying it).
- **Major 2: where the allow-list is checked.** Resolved: Flow step 1 gives the order (approvable, channel, note);
  step 4 says consume checks the channel too.
- **Major 3: typing a cancelled code.** Resolved: cancelled entries are kept for 40 minutes and answer "cancelled";
  not a miss.
- **Major 4: two texts for the superseded refusal.** Resolved: one quoted string.
- **Nits:** Pax named with its file; `CODEX_SANDBOX` explained; the others are wording and left as is.

VERDICT: GO
