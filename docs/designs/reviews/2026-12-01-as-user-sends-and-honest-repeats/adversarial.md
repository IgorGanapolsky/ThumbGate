---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-01-as-user-sends-and-honest-repeats.md
doc_sha256: 31de844930a6a1f680c75f4874200cd471915a47bb0cef313dd36695fa637e5c
reviewer_run: subagent:a71de8fd6b48e2bba
verdict: GO
blockers: 0
---

# Adversarial review (Goldfish, design critic)

Persona `vendor/elephant-goldfish-model/agents/design_critic.md`, standard `resources/document_standards/feature-spec-standard.md`. Each round is a new subagent with no conversation history, given only the doc, the persona, the standard and the repository files the doc names. The front matter records the latest finished round. Earlier rounds are kept below with how each finding was resolved. Reviewer wording is condensed, not changed in meaning.

## Round 7: GO (0 Blockers, 4 Nits) on doc_sha256 a9ba719d… (revision 7, commit 76f6d18)

Reviewer run `subagent:abd9bd4fb145b4ab7` (egm-design), scoped to the round-6 resolutions. B1, M1 and N1 hold. It searched for a remaining single-line skip (quoted program names, every `git commit` option, `=`, `@`, `%`, `+`, splitting, surrogate pairs and NUL, the notes-only path, `originalCommand`) and found none: every route left runs only config, hooks or binaries already on disk, which is the recorded script-file trade-off.

| # | Severity | Finding | Resolution (revision 8) |
| --- | --- | --- | --- |
| N1 | Nit | `GIT_RUNS_OPTION` after `commit` is mostly global options, and only leading quotes were stripped (`-"c"`). | All quotes removed before the test; the doc calls the list defence in depth. |
| N2 | Nit | Files and plan lists did not name `isPlainShellText` or `hasUnquotedRedirect`. | Both lists name them. |
| N3 | Nit | "printf with any option" understates the rule. | Now "any argument starting with `-`". |
| N4 | Nit | A tree unpacked earlier can bring its own `.git` config, hooks or a PATH shadow. | Already covered by the script-file trade-off; the skip does not widen it. |

## Round 6: NO-GO (1 Blocker, 1 Major, 1 Nit) on doc_sha256 07ea0dfd… (revision 6, commit ed32e25)

Reviewer run `subagent:ac237faa8dde62799` (egm-design). All round-5 resolutions hold. It found one more way to make an allowed name run something: define a function with that name.

Decision: stop listing what is dangerous and list what is safe. Each part may now hold only plain words and quoted text with no expansion, checked character by character. A function definition, glob, brace, tilde, `!`, `$` or backslash outside single quotes makes the part count as running.

| # | Severity | Finding | Resolution (revision 7) |
| --- | --- | --- | --- |
| B1 | Blocker | `echo () ( curl ... ); echo hi` defines a function named after an allowed program. The check read only the first word of each part. | `isPlainShellText` allows only `[A-Za-z0-9 \t-_./=:,@%+]` outside quotes and no `$`, backtick or backslash inside double quotes. Deny tests for the `echo` and `true` forms; they fail without the fix. |
| M1 | Major | `printf -vEDITOR ...` (attached form) assigns an editor variable that `git commit` then runs. | `printf` with any option word counts as running. Deny test. |
| N1 | Nit | `\v`, `\f` and U+00A0 split words in JavaScript but not in bash. | Words split on space and tab only; any other whitespace fails `isPlainShellText`. |

## Round 5: NO-GO (1 Blocker, 3 Nits) on doc_sha256 a9a1b262… (revision 5, commit 0fd7d0d)

Reviewer run `subagent:a9e3636d973adf9d4` (egm-design). It found all round-4 resolutions hold (NB1, NM1, N-a, N-b, N-c) and that every remaining allowed program has no option that runs a command. It found that the skip's quote tracking can differ from bash's.

| # | Severity | Finding | Resolution (revision 6) |
| --- | --- | --- | --- |
| B1 | Blocker | A `#` comment holding an apostrophe, `$'...'`, or a backslash before a quote next to a heredoc header put the splitter out of step with bash, so a multi-line command with a curl send on its own line was skipped. | Only a single line is judged: a newline, a word-initial `#`, `$'` or `$"` counts as running, and the heredoc-stripping step is gone. Deny tests for all three inputs; they fail without the fix. The comment fixture now mentions the endpoint without a comment. |
| Nit 1 | Nit | `printf -v` assigns a variable; `./cat` or `/tmp/x/grep` passed by base name. | `printf -v` counts as running; the program must be named bare. |
| Nit 2 | Nit | Pinning needs the exclusion set at record time. | Recorded in Accepted trade-offs with step 10's ordering. |
| Nit 3 | Nit | Top-blocked and last-promotion can show a learned gate id of an excluded project. | Recorded in Accepted trade-offs (ids are slugs, no incident text). |

## Round 4: NO-GO (1 Blocker, 1 Major, 3 Nits) on doc_sha256 ce787de6… (revision 4, commit 5d302a7)

Reviewer run `subagent:a6e46e49ec6331947` (egm-design), scoped as a final re-audit. It traced code by hand and found every round-3 resolution holds as written (B1, B2, M1-M4, N1-N6, with file and line evidence), and the round 1 and 2 spot checks still hold. It found one new instance of the round 2 and 3 Blocker class and recommended narrowing the skip rather than patching it again.

Decision: the design was narrowed, as the skill asks after a third round with Blockers. The mention-only list no longer grows by patching; it shrank to programs with no option that runs a command, git to `commit` only, and any redirect counts as running. The narrowing removes entries and adds a refusal, so it cannot widen what is skipped, and each round-4 input is now a deny test that fails without the fix. Round 5 checks only the narrowed skip and these resolutions.

| # | Severity | Finding | Resolution (revision 5) |
| --- | --- | --- | --- |
| NB1 | Blocker | `git grep -O`/`--open-files-in-pager` and `rg --pre` run a program; an `echo`/`printf` redirect into `.git/config` (`core.fsmonitor`, a textconv, a clean filter) is run by a later `git status`/`show`/`add`. | `rg` and `jq` removed; git allowed only as `git commit`; any part with `<` or `>` outside quotes counts as running. Deny tests for all three inputs plus `echo x > f && git commit`; they fail without the fix. |
| NM1 | Major | `readProjectGates` showed an excluded project's learned gates kept in the shared root store (with incident text) in `/v1/projects`. | Gates whose `projectKey` the filter rejects are dropped (generated stores only); the spy test asserts the project is absent from the catalog. |
| N-a | Nit | Dashboard feedback entries and the gate audit series read excluded rows. | Feedback entries filtered; the audit series (counts only) recorded under Accepted trade-offs. |
| N-b | Nit | The 16-folder cap could push out the inside origin. | Origins under an excluded root are pinned; test records 20 outside clones and the key stays excluded. |
| N-c | Nit | The self-protect tests run with a custom state dir. | Accepted: the assertions target the default and XDG paths directly; noted here. |

## Round 3: NO-GO (2 Blockers, 4 Majors, 6 Nits) on doc_sha256 8969e7b1… (revision 3, commit 246d8c5)

Reviewer run `subagent:a28a0b8d175318432` (egm-design), given the doc and this record and asked to verify each claimed resolution against the code. It traced code by hand. It found that round 1 B1, B2 and B4 hold, round 1 B3 holds for the readers it named, round 2 B1 holds only partly (git and pagers), round 2 B2 holds for the functions named, and round 2 B3 mostly holds (one folder per key).

Deviation from upstream: EGM allows one re-audit per stage, and the skill says to narrow or escalate after a third round with Blockers. Both round-3 Blockers are the same classes as round 2 (a mention-only program that can run commands; an all-projects reader the list missed), so the design was not narrowed: the fixes close the classes (an allowlist of git subcommands, and the exclusion moved into `accountDirectories`, which every catalog reader uses). Round 4 is scoped as a final re-audit of these fixes, as the design-review-gate design did.

| # | Severity | Finding | Resolution (revision 4) |
| --- | --- | --- | --- |
| B1 | Blocker | `git` was mention-only, but `git config alias`, `rebase --exec`, `bisect run`, `submodule foreach`, `difftool -x`, `--upload-pack` and `GIT_*`/`LESSOPEN` prefixes run commands. | `git` allowed only as `git commit|log|show|status|add|grep` with no option matching `GIT_RUNS_OPTION`; any `VAR=` prefix is never skipped; `less` and `more` removed. Deny tests for the alias, `rebase --exec`, `GIT_PAGER=`, `LESSOPEN=` and `--ext-diff`. |
| B2 | Blocker | `computeAllProjectsCounts` reads `~/.thumbgate` through `readProjectRows`, whose `accountDirectories` opened every `projects/*` store, including the excluded one; `/v1/projects` and project dashboards too; `generateDashboard` showed memory and audit rows of the excluded project. | `accountDirectories` skips excluded stores (so `accountAttribution`, `readProjectRows`, `readProjectGates`, `buildProjectCatalog` never open them); `readProjectRows` filters on the resolved project key; `generateDashboard` filters memory, audit and diagnostic rows. Spy test: no file under the excluded store is opened, with a row that has no `projectKey`; it fails without the fix. |
| M1 | Major | The skip trusted a caller-supplied `originalCommand`. | Trusted only when `canonicalizeCommandForGates(originalCommand) === command`; spoof test. |
| M2 | Major | `gate-state.json` outside `.thumbgate/` (XDG, sandbox, custom state dir) was not protected. | `thumbgate/gate-state.json` added to the self-protect patterns (XDG and sandbox); test for the XDG path. A custom `THUMBGATE_STATE_DIR` and `cd`-relative writes recorded as a trade-off (only the audit record is skipped). |
| M3 | Major | `project-origins.json` kept one folder per key, so a second clone outside the folder un-excluded the project. | Up to 16 folders per key; a key is excluded if any is under a root; test. |
| M4 | Major | A gate already at `block` from agent rows never became `hardDeny` after a typed thumb. | It gets `hardDeny` and `humanCount` once a typed thumb lands (unless self-tuned); test, which fails without the fix. |
| N1 | Nit | Stale "twice" / "two thumbs" comments. | Updated in `gates-engine.js` and `auto-promote-gates.js`. |
| N2 | Nit | The free-tier cap could drop a new one-thumb gate. | `hardDeny` gates are ordered first before the cap. |
| N3 | Nit | Hashing up to 10 MB on the hook path. | Cap 1 MB, and a size change denies without hashing. |
| N4 | Nit | Loaders filter only the raw `projectKey`. | Recorded in Accepted trade-offs; `readProjectRows` uses the resolved key. |
| N5 | Nit | Transcripts of a session started in a parent folder. | Stated under Non-Goals. |
| N6 | Nit | Registry comment said origins come only from the identity cache. | Updated. |

## Round 2: NO-GO (3 Blockers, 6 Majors, 7 Nits) on doc_sha256 a9ca720a… (revision 2, commit 54ffc32)

Reviewer run `subagent:ad722a8b17749ed55` (egm-design). It had Read, Grep and Glob only, so it traced code by hand and ran no probes.

| # | Severity | Finding | Resolution (revision 3, commit 246d8c5) |
| --- | --- | --- | --- |
| B1 | Blocker | The mention-only skip split on `;`, `|` and found `#` without regard to quotes, so a body with `#general`, `PR #5513` or `; git log` skipped the floor entirely; a host in a variable or base64 to `sh` was skipped too; `find`, `awk`, `sed` can run commands. | `splitUnquoted` splits only outside quotes; the skip applies only when every part runs a mention-only program; `$(`, backticks and process substitution never skip; `find`, `awk`, `sed`, `gh` removed; `git -c` not mention-only. Seven new deny cases in `tests/outbound-as-user-evidence.test.js` (body `#`, body `;`, variable host, base64 to `sh`, `find -exec`, `awk system()`), plus `cd docs && git commit -m "...; done"` still not flagged. |
| B2 | Blocker | `scripts/feedback-aggregate.js` (dashboard, global status line, cache updater) read every `~/.thumbgate/projects/*` store with no exclusion and counted guessed thumbs. | `listFeedbackStoreDirs` drops excluded stores, `collectAggregateLogEntries` drops rejected rows, `computeAggregateFeedbackStats` counts typed thumbs only, and the dashboard's legacy `projects/` loop skips excluded stores. Test in `tests/excluded-stores.test.js`. |
| B3 | Blocker | Mapping `projects/<key>` stores and shared rows back to a folder used only the project-identity cache, which is capped and not written under git `includeIf`, so exclusion failed open. | Every capture records its origin in `project-origins.json` (`recordProjectOrigin` in `projectForCapture`); with an exclusion set, unknown origins fail closed for stores and rows; `projects/<name>` matched by base name too (that is how `getGlobalFeedbackDir` names them). Tests: fail-closed cases and a real `includeIf` capture in a fake HOME. |
| M1 | Major | The repository's unblock skill lets an agent lift a one-thumb block itself. | Recorded in Accepted trade-offs: kept per the owner's standing rule; bar 1 counts the retry and bar 3 the override, which is the revert signal. |
| M2 | Major | A second thumb on an already-blocking gate left `humanCount` at 1, so the rollback script would demote it. | `humanCount` refreshed on every promotion pass; the loop test asserts 2 after the second thumb. |
| M3 | Major | Down text included the rated reply, which matches the lesson by construction. | Reply left out; only the person's own words (or a context they wrote) are matched. Test: a reply quoting the lesson with unrelated words is not a repeat. |
| M4 | Major | `node scripts/gate-satisfy.js` does not exist in an installed project, and there was no CLI path. | `thumbgate satisfy` added; `gate-satisfy.js` now ships in the package; gate message and tests use it from a project outside the repo. |
| M5 | Major | An agent could write `gate-state.json` directly and skip the audit. | `gate-state.json` added to the self-protect store list; test denies a Write and a shell write. |
| M6 | Major | The scorecard's home scan listed the inside of an excluded folder directly under home. | Each root and repo is checked before `readdir`; test spies on `readdirSync`. |
| N1 | Nit | The `mcp__Slack__slack_send_message` trade-off had the order wrong. | Corrected: this gate denies first, then `outbound-email-send` still needs an admin approval. |
| N2 | Nit | `guessedThumbs` was 0 under `strictHuman: false`. | Always computed against the typed filter; test added. |
| N3 | Nit | Two different stop lists for lesson terms and down text. | Documented in §4; the asymmetry can only under-count. |
| N4 | Nit | The 90 s window often misses the agent's later record of the same mistake. | Recorded in Accepted trade-offs as a follow-up. |
| N5 | Nit | GET-with-query Slack sends and HTTP tools without `method` are not covered. | Recorded in Accepted trade-offs. |
| N6 | Nit | Symlinked workspace roots slip past the transcript check. | Both as-written and real forms compared; test added. |
| N7 | Nit | A project's own reads inside an excluded folder are unchanged. | Stated under Non-Goals. |

## Round 1: NO-GO (4 Blockers, 6 Majors, 5 Nits) on doc_sha256 c688c386… (revision 1, commit 2eb2003)

Reviewer run `subagent:ac9dd15eb9918ad67`. It ran `matchesGate` against the real gate config and built a fake HOME for the excluded-stores claim.

| # | Severity | Finding | Resolution (revision 2, commit 54ffc32) |
| --- | --- | --- | --- |
| B1 | Blocker | A Slack user token before the URL (the usual curl order, `-F token=`) was missed. | Whole-command lookaheads anchored at `^`; `xoxc-` and query-string tokens added; header-first and `-F token=` tests. |
| B2 | Blocker | MCP connector sends, HTTP-request tools, headers, `az rest`, `Invoke-RestMethod`, `New-MgChatMessage`, `-d'..'`, lowercase `post`, `$batch` and the Slack SDK were not matched. | MCP tool-name branch; gate in `REQUEST_BODY_GATE_IDS` with a method/URL/headers surface; case-insensitive pattern; all cases tested. Script-file indirection recorded as a trade-off. |
| B3 | Blocker | The scorecard's own `listStores` (and golden examples, lesson checks, `extraDirs`) still read the excluded store; matching was not realpath or case-insensitive; `projects/<key>` stores not mapped. | Every reader filtered; canonical paths; project-key mapping; scorecard test. |
| B4 | Blocker | One guessed thumbs-down could create a `hardDeny` block. | `humanCount` counts typed thumbs only; test added. |
| M1 | Major | Any non-empty file opened the gate; relative paths resolved against the wrong cwd. | Fingerprint (realpath, size, SHA-256) at satisfy time against the satisfy call's cwd; an edited file denies. Binding file to message recorded as a trade-off. |
| M2 | Major | Human provenance can be forged through MCP arguments. | Recorded as a pre-existing trade-off with a follow-up. |
| M3 | Major | Commands that only mention an endpoint got a critical deny. | Mention-only skip added (reworked again in round 2). |
| M4 | Major | The repeat metric over-matched: no window, request words included, one down marked many injections. | 7-day window, nearest injection only, request left out; test added. |
| M5 | Major | Conflict with the earlier "learned rules warn" statement; owner decisions not linked. | Decision record `docs/decisions/2026-12-01-one-thumb-blocks.md` linked; code comment updated. |
| M6 | Major | Rollback left one-thumb `hardDeny` gates in place. | Rollback section with a clean-up command; gates record `humanCount`. |
| N1-N5 | Nit | Double state read; missing Slack methods and `xoxc-`; window covers any recipient; small sample; no receipts. | Single read; `postEphemeral` and `xoxc-` added, `files.upload` recorded; "any recipient" trade-off; 20-sample minimum; receipts in the PR body. |

## Rounds 8 to 12 (stack PR 3, revisions 10 to 14)

#5528 was squash-merged, so round 7's revision is no longer in this PR's history. Each round below is a new subagent given the doc, this record and the working tree of the parts 1-2 PR. Every Blocker fix has a deny test in `tests/outbound-as-user-evidence.test.js` that fails without it.

| Round | Run | Verdict | Finding | Resolution |
|---|---|---|---|---|
| 8 | `subagent:afb83d9a20f88b87f` (rev 10) | NO-GO, 1 Blocker | PowerShell (curly quotes are quotes) and cmd.exe (`'` is not a quote) reach the gate as `Bash`, so a bash-quoted span hid a chained send. | Non-ASCII anywhere and `; & \| < > ^` inside quotes count as running (rev 11). |
| 9 | `subagent:a7dc626cb4e4ffa31` (rev 11) | NO-GO, 1 Blocker, 2 Minor | The notes-only shortcut ran before that check (`... > notes.md`); cmd `%VAR%`; cmd runs `.\grep.bat` first. | `hasForeignShellHazard` runs first; `%` refused; `.bat` recorded as a trade-off (rev 12). |
| 10 | `subagent:aa299cd054615a501` (rev 12) | NO-GO, 1 Blocker, 1 Major, 2 Nit | `\"` read as an escape by the notes parser but not by PowerShell or cmd; a heredoc run line by line by cmd. | The notes-file shortcut is removed for this gate (rev 13). |
| 11 | `subagent:aec2d59efb321c41c` (rev 13) | NO-GO, 1 Blocker, 1 Major, 2 Minor | Any tool with a `command` field got the skip (decoy field on an MCP or HTTP send); fish's `\'`; same decoy hole on the `outbound-email-send` notes skip; no argv test. | Skips apply to canonical `Bash` only; any backslash counts as running; argv test added (rev 14). |
| 12 | `subagent:a71de8fd6b48e2bba` (rev 14, 31de8449) | GO, 0 Blockers, 2 Minor | A first, cut-off report claimed an `originalCommand` canonicalisation bypass; the full report retracted it as not reproducible. Minors: `git commit -cHEAD` (inside the editor-config trade-off); Cursor tool name without `mcp_server_name`. | Hardened anyway: `command` and `originalCommand` are judged separately (rev 15). Minors are follow-ups. |
