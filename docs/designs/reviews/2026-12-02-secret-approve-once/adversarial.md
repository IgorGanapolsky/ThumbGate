---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-02-secret-approve-once.md
doc_sha256: af204d4f5c5ec2bf550510e96a8e9e3c936232fe794f2dfaaa12b9d7b61b3cbf
reviewer_run: subagent:aa42c5450d6ba6cc7
verdict: GO
blockers: 0
---

# Adversarial review (Goldfish, design critic), round 9 on draft 11

Question asked: does any path let a call through that origin/main denied, without the person's typed code; and do
the doc's claims match the code?

Verdict: GO, no blockers. The reviewer found no such path (Part A's ARN skip is intended and described), and checked:
no code and no use without a session id; no twin pass in Cursor; protected-action approvals never open the approvals
file names, and self-protect stays a default hard block; `thumbgate_plugin_hook` can only turn "ask" into "deny";
the recent-commands skip is keyed on the approved command; repeat-after-deny loosens nothing; MCP `gate_check` and
decision-check never get or use a code; scrypt, slot, lock and audit figures match the code.

Majors, resolved in draft 12:
- M1 `description`/`timeout` were dropped from every tool's fingerprint, so a non-Bash call (an MCP issue tool) with a
  different `description` could ride a grant. Now dropped for Bash only; test "description and timeout are left out
  of the fingerprint only for Bash".
- M2 Part A scope list: staged-commit scans never run the heuristic; the prompt guard and memory firewall do. Doc
  corrected and the loosening stated as intended.

Nits, resolved in draft 12: N1 plugin hook now forwards `cwd` (stated); N2 unused `generation_id` forwarding removed;
N3 `APPROVED_ONCE_COMMANDS` is never cleared (stated, errs toward privacy); N4 Agent SDK app started from a Claude Code
terminal (stated as the stream-reading case outside the model); N5 `thumbgate cursor-gate` named in the self-run
threat sentence. Left as is: N6 `ln` symlink then Write is a route the hard floor does not see, already covered by the
threat model (same gap as `gate-state.json`); N7 the twin pass matches the `tool_use_id`, which names one call.

## History

- Rounds 1-4: packaging missing, twin window too loose then too short, host allow-list gaps, summary masking.
- Round 5 (draft 7): GO, later reopened by new code.
- Rounds 6-7: Cursor preToolUse deferral failed open (removed), recent commands kept the value, tombstones, session
  scope.
- Round 8 (draft 10): NO-GO. B1 `approve_protected_action` could open the approvals file; B2 Cursor twin pass let a
  repeat in the same turn through; M1 recent-commands skip depended on clippable text. All fixed with tests in
  draft 11, which also fixed a regression the round exposed (the plugin hook could get "ask" from self-protect).
- Round 9 (draft 11): GO.
