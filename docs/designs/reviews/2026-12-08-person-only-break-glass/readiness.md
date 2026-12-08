---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-08-person-only-break-glass.md
doc_sha256: a3536607454e5ff607e7719d0566d13cbeb4cbccef3c2f4fac3af91359f99446
reviewer_run: ad70c45d2020b24f5
verdict: GO
blockers: 0
---

An earlier readiness run (a different reviewer, on an earlier committed revision) said NO-GO with one Blocker: `tests/hold-exits.test.js` runs `break-glass` through the CLI and would fail under the TTY refusal. Resolved in the doc: that test is in Files, in the verify list and its change is specified. Its Majors on the heredoc mechanism, the interpreter list and the parser regex were also resolved in the doc text.

This run reviewed the final text (hash above) against the code. The reviewer confirmed both adversarial Majors resolved, and that the code claims hold (prompt envelope, `hookAutoCapture` insertion point, `cursor-prompt`, the Bash floor path, the helpers, the `breakGlassEmergency` return shape, the flat npm test list). It did not open `tests/break-glass-bash.test.js` and did not check the heredoc pre-pass against the full shell helpers.

Blockers: none.

## Major

1. Test isolation of grant state is unspecified: the CLI tests that expect a grant would write into the developer's real `~/.thumbgate`. Accepted for the design text and applied in the implementation: every new test sets `THUMBGATE_STATE_DIR` to a temp dir in the spawn environment and reads `protectedApprovals` from `<dir>/governance-state.json`.
2. The REQ-06 rewrite needs a helper that can pass stdin. Accepted and applied in the implementation: `run` in `tests/hold-exits.test.js` gets an optional `input`, and the chat-route case uses the same state-dir isolation; the refusal case does not depend on markers because piped stdio already refuses.

## Nit

Compound heredoc header lines (the segment that holds the interpreter decides; non-interpreter heredoc bodies are dropped as `stripNonInterpreterHeredocBodies` does); node flags before `cli.js` (the first non-flag argument that ends `cli.js` or `cli` is the script); exact changeset, README and help texts and how the floor tests call `matchSelfProtectHardFloor` (with the `self-protect-config` gate loaded from `config/gates/default.json`); `AGENT_ENV_MARKERS` is an array of the six names. All settled in the implementation.
