---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-08-person-only-break-glass.md
doc_sha256: 4eafb7d0a6d29260c1b61e49e54ea191ba59a0ba47c56c41b64d67f4ad059f69
reviewer_run: a6ae54238f54eede8
verdict: GO
blockers: 0
---

Round 3 reviewed the revision with the hash above. Rounds 1 and 2 (other reviewer runs, earlier committed revisions) said NO-GO; their Blockers and what resolved them:

- Round 1 B1: `hook-auto-capture` is an ordinary CLI subcommand, so a shell caller can impersonate the person's prompt. Resolved: the floor rule covers `hook-auto-capture` and the chat route needs a JSON `UserPromptSubmit` payload; the residual is named in Non-goals.
- Round 2 B1 (`cursor-prompt` spawns `hook-auto-capture`), B2 (`breakglass` alias), B3 (text rule gaps and the claim "whatever wrapper"), B4 (a child agent session such as `claude -p` fires a genuine payload). Resolved: both subcommands and the alias are guarded, the claim was narrowed to common shell forms, the child-session spelling is matched for four agent CLIs and the remainder is the headline non-goal. Majors on first-argument matching, heredoc stripping and interpreter scope were applied (first argument only, non-interpreter heredocs stripped, scan limited to the interpreter segment).

Round 3 findings: no Blocker. Verified true against the code: `breakGlassEmergency` is called only from `bin/cli.js`; `satisfyCondition` rejects `thumbgate_break_glass` for other sources; `extractPromptEnvelope` returns `hookEventName` only for JSON; the CLI dispatches on `process.argv[2]`; `cursor-prompt` spawns `hook-auto-capture` with its own stdin; the reused shell helpers exist.

## Major (resolved in the final text)

1. The rule refuses every agent call to `hook-auto-capture` and `cursor-prompt`, including the README demo. Resolved: named in Risks as a deliberate trade-off, README demo to be reworded.
2. The interpreter scan had two inconsistent scopes (segment versus whole command). Resolved: both places now say the interpreter segment plus its own heredoc body, with an allow test for a `cat` heredoc followed by `node --test`.

## Nit (resolved)

Codex payload unverified (stated in Risks), reconciled with the Claude-Code-only goal; the parked-reminder skip on early return accepted; package-runner flag handling specified in step 1/3.
