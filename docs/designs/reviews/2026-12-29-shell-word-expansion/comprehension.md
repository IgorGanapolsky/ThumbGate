---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-29-shell-word-expansion.md
doc_sha256: b288384beffbdca2e44452c983ad73b52d37f5b7acd8777d50dea733fd51c2e8
reviewer_run: a87f02e52fa234e03
verdict: GO
blockers: 0
---

# Comprehension review (final text)

What this proposes: the security baseline expands braces the way bash does, once, inside `parseShell`, so every
baseline check judges the words a program receives. Only unquoted, unescaped braces, commas and dots take part.
Expansion is capped at 1024 words per word, 4096 per simple command and 4 million characters of work, and going over
a cap asks for approval even in warn mode. A file fed to a listed reader command through `<` is checked like a file
argument.

The install-script path, raised in an earlier round, carries the over-limit finding at catastrophic tier; git hooks
keep it; both share the work budget. The limits, what is and is not expanded, the replacement of typed stand-in
characters, the `<` check and the known limit about `gates-engine.js` match the code. Tests were not run by the
reviewer and behaviour was not compared with a real bash.

No blockers. Nits:
1. If an install script both passes a limit and triggers a deny, the deny message can quote the limit finding and not
   name the dangerous action. The decision is still deny.
2. Outside this design: only the limit finding keeps its catastrophic tier on the install-script path; other inner
   findings become the high or medium install-script finding, as before. It may deserve a separate follow-up.
3. "Catastrophic tier" and "warn mode" are defined in the script header, not in the doc.
