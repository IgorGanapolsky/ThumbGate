---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-04-field-feedback-a-plus.md
doc_sha256: 7d5a5cf2523366fe2ddda1bcd2029e81f6745266cd680b290948a950c8b7e8e0
reviewer_run: subagent:adac8c9911b6fe57d
verdict: GO
blockers: 0
---

# Adversarial review (Goldfish, design critic)

There were five rounds. Each round was a fresh reviewer with no author context, reading the doc and code as they stood then. Rounds 1 to 4 returned NO-GO, and the design was narrowed after each one. Round 5 ran every candidate input against both the fast path and the full engine and returned GO. Its two MAJOR findings were fixed after it (commit 6131309). The readiness review reads that final text and re-checks those two fixes, each of which has its own test.

## Round 5 (final): GO

The reviewer read revision 7d5a5cf2 and reproduced every finding with a shell.

- **Fast path vs full check: 35,765 single-word reads, 0 mismatches.** The words were every literal word in `config/gates/*.json`, the profiles, `gates-engine.js`, `secret-scanner.js`, `tailscale-october-access.js` and `canary-gate.js`, each in five read templates. Of the reads the fast path allowed, the full check denies none.
- **Dangerous phrases: 61 in grep, pipe, `;` and newline forms, 0 mismatches.**
- **Timeout floor: 41 risky inputs, no allow where the full check denies.** The floor denies everything the full check denies, and is stricter for two sends.
- **An engine or floor error now denies.** On main it allowed.

| Finding | Severity | Resolution |
| --- | --- | --- |
| After a timeout, approval gates (deploy, migration, privileged container, permission change) are allowed under strict mode, because the floor only looks at block gates. Same gap in the Cursor MCP gate. | MAJOR | Fixed in 6131309. `timeoutMustDeny`: under strict mode, or for an agent-config change, a timeout denies on both hosts. Test: "timeouts deny under strict mode on both hosts". |
| `find . -del*` expands to `-delete` when a file of that name exists. Not a regression: the full check allows it on main. | MAJOR (pre-existing) | Fixed in 6131309. An option word holding `*` takes the full check. Test: "fast path refuses globs inside option words". |
| The budget stops waiting, not computing. An 80 KB padded command took 77 s under strict mode, on main as well. | Pre-existing | Recorded under Risks. Capping input size is the follow-up. |

## Round 4: NO-GO, 3 blockers (fixed in 602aafc)

| Finding | Resolution |
| --- | --- |
| BLOCKER: proven lesson checks (`lesson-checks.json`), which hard-deny by default, were not consulted. | `learnedBlockMatches` reads enabled lesson checks. |
| BLOCKER: owner extra-gates hardDeny entries were ignored. | It reads `THUMBGATE_EXTRA_GATES` or `~/.config/thumbgate/extra-gates.json`. |
| BLOCKER: an inline `--password` value with a space passed. | `password` and `passwd` are protected text. |
| MAJOR: a timeout dropped the owner-approval ask on an agent-config change. | A timeout on such a change denies. |
| MAJOR: the fast path could look in a different feedback folder than the engine. | It checks every folder the engine might read, from both cwds. |
| MINOR: wildcard option injection, git patch options, `git blame` textconv, kill and env text. | Leading `*` refused, git options allow-listed, blame removed, more protected text. |

## Round 3: NO-GO, 1 blocker (fixed in f7ff813)

| Finding | Resolution |
| --- | --- |
| BLOCKER: `echo` with a database connection string passed, while main hard-denies it. | A strict character set (no quotes, `:`, `@`, `=`), `echo` and `tree` removed, connection strings and password variables protected. |
| MAJOR: kill and outbound-API text, learned blocks on reads, connection-string leak in the block log, engine require outside the try, `tree -H`, `rg --hostname-bin`. | Each fixed. Fixtures in `tests/field-feedback-2026-12-04.test.js`. |

## Round 2: NO-GO (fixed in 5d45326)

`sed` bypass, quoted options, an engine throw that allowed, short passwords in the block log, and secret paths after `&&`. All five were fixed with fixtures.

## Round 1: NO-GO, 5 blockers (fixed before round 2)

Lone `&`, verbs that write, un-normalized tool input, Cursor MCP fail-open, and a false "blocked" message on thumbs-down. The MCP hook kept `failClosed: true`, and the others were fixed with fixtures.
