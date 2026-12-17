---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-16-person-escape-hatches.md
doc_sha256: f365f3379d58daafefdede946dd082c88848e4f0b2df7ab580dd989e3cdb8ca5
reviewer_run: af6f48ef05e4475c5
verdict: GO
blockers: 0
---

Second pass, on the revision committed as 47ae8a8, after a first pass (run a8993f7463c47affa, revision f10ab25, hash 78cfc0f68c6d2ce73f65d7563d41ea83d8d1efac4b155c04cde24519a619c22a) returned NO-GO with one Blocker.

First-pass Blocker: the new `ask` fired in `auto` permission mode, where `askOwner` has no evidence a person answers. Resolved: the code requires `permission_mode !== 'auto'` as well as `ownerSeesPrompt`, with a test.

First-pass Majors: the shape check accepted env prefixes, wrappers, paths, scopes and URL or file version specs, and the prompt text was truncated at 200 characters. Resolved: five anchored regexes, versions limited to `[\w.-]+`, a 120-character cap, no truncation, and tests for each crafted command.

Second-pass result: both first-pass items are fixed in code and the reviewer found no way for an agent to forge the ask path. No Blocker.

Second-pass Majors and how they were resolved:

1. "The person approves exactly what runs" was overstated, because a planted shim on PATH, `node_modules/.bin` or a project `.npmrc` or `.yarnrc.yml` could change what an approved string runs. Resolved: the claim now says "exactly this string" and Risks and limits lists the residual risk and that any published version or dist-tag is accepted. The person remains the approver; this is not a silent bypass.
2. The doc claimed `ask` ends evaluation, while the code lets a later refusing floor rule win. Resolved: the doc now matches the code.
3. Tests sampled few forms and asserted only "not ask" for some denies. Resolved: more forms, the 120/121 boundary, autonomous and missing-mode cases were added.

Nits (redundant regex, dist tags, a single `auto` helper, PR citations) are noted and left for later.

VERDICT: GO
