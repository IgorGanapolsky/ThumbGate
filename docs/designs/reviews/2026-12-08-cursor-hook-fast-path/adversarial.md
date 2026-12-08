---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-08-cursor-hook-fast-path.md
doc_sha256: 9a932c3509803abd14b80688f71ead3d3e302390fd712e4e99730ae4951cd4db
reviewer_run: af09d85bbd58b8992
verdict: GO
blockers: 0
---

Round 1 (revision 4e8a6731, reviewer run a475face22dd77b82) said NO-GO with two Blockers on the first draft, which had a name-based fast path for read-named MCP tools: B1, the verb classifier did not match the engine's own substring name rules (for example `get_scheduled_messages` would skip the outbound-message gate); B2, a denylist of write words over server-defined tool names fails open (query and fetch tools carry writes). Resolution: the MCP name-based fast path was removed entirely. The 1,348-line log on the owner's Mac showed 87 percent of the timeouts were `run`, `act`, `grep`, `wait` and `tabs`, none of which a read-name rule would catch. The design now keeps only the shared one-shot options, a 5,000 ms MCP budget and the existing shell fast path.

Round 2 (this report, a fresh run on revision 9a932c35). Confirmed with no denial regression found: hookRunOptions is a faithful extraction of the old inline block; the only deny lost under skipLessons is the knowledge-conflict deny, reachable only under the strict switch that keeps lessons loaded; the strict-knowledge Bash pattern cannot match a command the fast path accepts; the shell fast path adds no allow path beyond Claude Code's.

Findings and resolution:
- Major 1, goal "no command denied today is allowed" untested. Resolved: Cursor-shaped fall-through tests added (git push, cat .env, cat ~/.ssh/id_rsa, redirect, rm -rf, strict mode, fast path off) and a written no-regression argument.
- Major 2, weak fall-through test. Resolved: the fast-path function is asserted directly for each case, and the push test still checks the budgeted gate does not fast-path it.
- Major 3, unbacked success numbers, "stops failing open" overclaim. Resolved: wording is now "fails open less often", the target is stated as not derived, the 5 s gain is called expected and not proven, the next step on a miss is named.
- Major 4, no rollback. Resolved: Risks lists the env switch for each part and warns Cursor may not inherit a shell environment.
- Nits (87 versus 88 percent, test HOME and extra-gates isolation, comment alignment, host field in audit rows) applied.

Verdict: GO (no Blocker).
