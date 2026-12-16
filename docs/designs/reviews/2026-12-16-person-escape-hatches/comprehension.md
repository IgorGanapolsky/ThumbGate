---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-16-person-escape-hatches.md
doc_sha256: f365f3379d58daafefdede946dd082c88848e4f0b2df7ab580dd989e3cdb8ca5
reviewer_run: a73e26131195eb9f1
verdict: GO
blockers: 0
---

Second pass, on the revision committed as 47ae8a8. The first pass (run a39559f999130aaac, revision f10ab25, hash 78cfc0f68c6d2ce73f65d7563d41ea83d8d1efac4b155c04cde24519a619c22a) also ended GO.

Findings, all Major or Nit, no Blocker:

- Major: "1.101.4" is never defined as the ThumbGate release. Resolved: the Problem names the release as ThumbGate's; the fix ships in the next patch release.
- Major: `ownerSeesPrompt` and "autonomous" are undefined. Resolved in the final text: the Plan lists each input (transcript under `.claude`, not the plugin hook, `THUMBGATE_AUTONOMOUS` unset, a prompting `permission_mode`) and keeps the explicit `auto` exclusion.
- Major: "approval ends evaluation" was asserted. Resolved: the doc now says an `ask` does not end the floor and a later refusal still wins.
- Major: audit signal and the person approving a prompt they did not understand. Accepted: the prompt shows the whole command and the doc states this is friction plus an audit signal, not authentication.
- Major: break-glass CLI refusal and PR 5871 / 5839 precedents unexplained. Accepted: the doc names the PRs and the reason (the CLI refuses non-terminal callers); the chat route is read from the real UserPromptSubmit payload.
- Major: goal "always" conflicts with deny in bypass, auto and promptless hosts. Resolved: the goal is stated as conditional under Risks and limits.
- Major: helper and hint text unspecified. Resolved: the Detailed Implementation Plan names `UNINSTALL_SHAPES`, `bashIsLoneUninstall` and the required hint substrings.
- Nits on notation (`[-y]`, `--dry-run`, `--yes`), undefined terms and rollback wording: fixed where cheap, otherwise left.

VERDICT: GO
