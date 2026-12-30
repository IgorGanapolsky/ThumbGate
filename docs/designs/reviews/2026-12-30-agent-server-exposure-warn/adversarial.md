---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-30-agent-server-exposure-warn.md
doc_sha256: 429a9a4a46a13b957af103b1c6b78bfdf173b18d0415d6f2f2afaf0d29ee81f1
reviewer_run: a6cbd26f3607cf02b
verdict: GO
blockers: 0
---

## Adversarial design review, round 2 (`egm-design`)

Verdict GO: 0 blockers, 3 majors, 7 nits, on the committed revision whose hash is above (earlier than the final text). An earlier round (run a3be9892d4110b262, GO conditional, 4 majors) found: the loopback lookahead scanned from every `(` and `{` start; shadowing also hides plain extra and team blocks; the strict-mode "never asks" claim was too strong; common launch forms were missing. All were fixed before round 2.

Round-2 majors and what was done after this report:
1. The message advised `HOST=127.0.0.1` for aegra, which the engine's NAME=value-stripped copy still matches. Fixed: the message now says `--host 127.0.0.1` for an MCP server and `HOST=127.0.0.1` in `.env` for aegra; the env-prefix form is pinned by a test and documented.
2. A long run of spaces after an anchor character made the lookahead rescan. Fixed: the anchor whitespace is bounded to 20 characters; `;` + 100,000 spaces and `(` + 100,000 tabs are in the timing test.
3. A warn skips the post-loop checks. Accepted and stated in the document (accepted effect 1).

Nits fixed or documented as known limits: quoted loopback values and two-space `--host  127.0.0.1` now count as loopback; the remaining false positives and misses (line continuations, `$(...)`, `then`/`do`, `timeout`, `--host` text inside another argument) are listed under known limits.
