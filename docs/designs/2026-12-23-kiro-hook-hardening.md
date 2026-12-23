# Kiro hooks, round two: shared store for global hooks, reads through self-protect, last reply on thumbs

*   **Author:** Claude (the design-writing agent; reviewers are fresh subagents)
*   **Status:** Proposed
*   **Date:** 2026-12-23
*   **Brief:** [concepts_brief.md](reviews/2026-12-23-kiro-hook-hardening/concepts_brief.md)

## Overview

ThumbGate gates the tool calls an AI coding agent is about to run and stores a person's typed thumbs up or down as lessons. Kiro, an AWS agent IDE and CLI, runs ThumbGate's hooks from a JSON file: `.kiro/hooks/thumbgate.json` inside one project, or `~/.kiro/hooks/thumbgate.json` for every folder (Kiro CLI V3 only). Kiro fires hooks on events. *Prompt Submit* fires when the person sends a prompt and gives the hook the typed text. *Agent Stop* (wire name `Stop`) fires when the agent finishes its turn. *PreToolUse* fires before each tool call and a non-zero exit blocks it. The first design, [2026-12-22-kiro-hooks.md](2026-12-22-kiro-hooks.md), added the PreToolUse gate hook (`thumbgate kiro-gate`) and the Prompt Submit thumbs hook (`thumbgate kiro-capture`). This design covers what the first live Kiro test on 23 Dec 2026 showed.

Terms. *Store*: the feedback directory that `resolveFeedbackDir` in `scripts/feedback-paths.js` returns; it holds the feedback log, lessons, `host-events.jsonl` and more. *Host events*: one line per Kiro hook run (`gate`, `capture`, `remember`) that `thumbgate compass` counts to show "Kiro: N thumbs captured, N gate checks, N blocks". *Gate lessons*: lessons the gate engine reads before it decides. *Self-protect*: the check in `scripts/kiro-hook-gate.js` that stops the agent from editing or deleting the ThumbGate hook file. *Protected file*: a file listed in `config/design-review-policy.json`, which is why this design exists (any edit over 20 lines needs it). *Global hooks*: the file `thumbgate init --agent=kiro --global` writes to `~/.kiro/hooks`.

## Problem

1. A global hook fires in every folder Kiro opens. `resolveFeedbackDir` creates `<folder>/.thumbgate` (seven files) when the folder has none, so every repo opened in Kiro collects clutter and the thumbs are scattered across repos.
2. Self-protect refused a command that only listed `.kiro/hooks` and read the feedback log. Its shell check matched words such as `find`, `install`, `cp` and `node -e` anywhere in the command, so ordinary reads were refused and the agent could not inspect its own hooks. A word-blocklist is also easy to evade (`timeout 5 rm ...`, `r=rm; $r ...`, `| sh`), so a rewrite must not simply loosen it.
3. A stored thumb says only "thumbs up". Claude Code adds what was rated from the Claude transcript file (`transcript_path`). Kiro's Prompt Submit hook passes the typed text and a session id, nothing earlier, so the lesson has no subject.

## Goals

*   With `--global`, thumbs, host events and gate lessons for a folder with no store of its own live in one shared store, `~/.thumbgate/kiro`, created private to the user (mode 0700). No file at all appears in a repo that had no store, including on error paths. A folder with its own store, or an explicit `THUMBGATE_FEEDBACK_DIR`, keeps using it. Per-project hooks behave as before.
*   Self-protect passes a shell command that names `.kiro` only when every part of it is a known read (listed in Plan). Everything else is refused, so a form nobody thought of fails closed. File-tool writes under `.kiro` stay refused.
*   A thumb typed after an agent reply is saved with the end of that reply, only that session's reply, only if it is under two hours old, secrets redacted, when Kiro provides the text.
*   Success measures: after thumbs and gate calls in 5 fresh folders, zero new files in those folders; every refused or passed form in the test corpus behaves as listed; a thumb in one session never carries another session's reply.

## Non-Goals

*   Changing what the force-push and other gates match (`scripts/gates-engine.js` is untouched). A force push whose text sits where a shell would run it stays blocked.
*   Reading Kiro's own chat storage, or any file outside the ThumbGate store.
*   Making self-protect a sandbox. The person owns the hook file and the CLI rewrites it; a script file that edits `.kiro` is outside what a command-text check can see.
*   Moving data already in project `.thumbgate/` folders into the shared store.

## Plan

**Shared store.** `scripts/kiro-hook-gate.js` gets `applySharedStore(cwd, env)`. It returns `env.THUMBGATE_FEEDBACK_DIR` at once when that variable is set (an explicit choice wins). Otherwise it removes `CLAUDE_PROJECT_DIR` and `THUMBGATE_PROJECT_DIR` from the hook's own environment, so the folder Kiro opened decides, not a project another tool exported. It then asks `resolveFeedbackDir({cwd, env})` for the folder's store. If that directory exists it returns `null` and changes nothing. If not, it creates `~/.thumbgate/kiro` with mode 0700, sets `THUMBGATE_FEEDBACK_DIR` to it and returns it. If `resolveFeedbackDir` throws, it also falls through to the shared store: failing into one private directory is the safe side compared with writing into a repo. The hook entry points (`runKiroGate`, `runKiroCapture`, `runKiroRemember`) call it first, before any host event is written, when the command was run with `--global`. Because the variable is set in the hook's own process, the capture child that `runKiroCapture` spawns (`hook-auto-capture`, with `env: process.env`) and `gates-engine` inherit it. `KIRO_HOOKS_GLOBAL` is `KIRO_HOOKS` with ` --global` appended to each command. `writeKiroHooks({global:true})` in `bin/cli.js` writes it to `~/.kiro/hooks/thumbgate.json` and `init` removes this project's own ThumbGate copy (recognised by every command matching `^thumbgate kiro-(gate|capture|remember)( --global)?$`), so Kiro does not run each hook twice. A project copy that a teammate committed and `init` did not write stays; Kiro then runs both, and the project copy uses the project's store. This is stated in the README.

Switch-over: if a repo later gets its own `.thumbgate/` (for example Claude Code runs there), hooks in that repo use it from then on. Earlier thumbs stay in the shared store.

**Reads through self-protect.** `selfProtectReason` still requires the command to name `.kiro` (case-insensitive, or a glob that can expand to it such as `.k*` or `.[k]iro`) or the hook's working directory to be inside `.kiro`. When it does, `shellMayMutate(command)` returns true (refuse) unless the whole command is known reads:
*   refused outright: a heredoc, `$(`, `${`, a backtick, a parenthesis or brace, `<(`, `>(`, and any redirect that writes a file (`> /dev/null` and descriptor copies like `2>&1` are fine);
*   otherwise the command is split on `;`, `&&`, `||`, `|`, `&` and newline. Every segment's first word must be on the read list: `ls cat head tail wc stat file du grep egrep fgrep pwd echo printf basename dirname realpath readlink jq cut tr uniq nl diff cmp which true test [ cd find sort git`. Anything else (a wrapper such as `timeout`, `time`, `sudo`, `xargs`, an env assignment, a variable, a shell, an interpreter, `sed`, `awk`, `tar`, `curl`) fails the check;
*   `find` fails with `-delete -exec -execdir -ok -okdir -fprint -fprint0 -fprintf -fls`; `sort` fails with `-o`, `--output`, `--compress-program`, `--files0-from`; `git` passes only for `log show diff status ls-files blame rev-parse shortlog describe` (optionally after `--no-pager`) and fails with `--output`, `-o`, `--ext-diff`, `--textconv`, `--exec-path`, `-c`, `--config`.
Quote characters are turned into spaces before splitting, so text inside quotes is read as if unquoted: this only makes the check stricter. The test corpus in `tests/kiro-hooks.test.js` has the reads that pass (ls, find, cat, grep, tail, `git log`, `2>&1`, `2>/dev/null` forms) and the refused forms, including every bypass named in the adversarial review of this design (wrappers, `$r`, `$(printf rm)`, `| sh`, base64 to shell, `sed -n 'w ...'`, `sort -o`, `tar -x`, `curl -o`, `git log --output`, `git -c core.pager`, `git checkout-index`, `find -fls`, `shred`, `perl -e`, glob and upper-case names, a working directory inside `.kiro`).

**Last reply.** A third hook, trigger `Stop`, runs `thumbgate kiro-remember`. `runKiroRemember` reads the stdin JSON and takes the first non-empty string of `assistant_response`, `last_assistant_message`, `response` plus `session_id`. With both present it writes the last 1,500 characters, passed through `redactSecretsDeep` (`scripts/secret-redaction.js`), to `<store>/kiro-replies/<sha256(session_id)[0:16]>.json` (mode 0600, folder 0700) with a timestamp, and deletes files there older than a day. It always records a host event `{kind:'remember', stored:true|false}`, so a run where Kiro sent no reply text is visible rather than silent. `runKiroCapture`, only for an explicit thumb, reads that session's file; when it is under two hours old it appends the text to the conversation window (`recordConversationEntry`) just before it hands the prompt to `hook-auto-capture`, which already folds the last eight window entries into the lesson ("The successful pattern was: ..."). A thumb with another session id, no session id, or a stale file gets no subject. The hook prints nothing and always exits 0, because hook output can be added to the agent's context and a failure must not change what the agent does. The Stop entry has `timeout: 20` like the other two; it does one small file write.

Evidence for the payload fields: kiro-cli 3.14.0 contains the strings `assistant_response` and `USER_PROMPT` beside its hook payload fields (`session_id`, `tool_input`, `tool_response`), found with `strings` on the downloaded binary; the Kiro hook types page documents `last_assistant_message` for Subagent Stop only; the hooks page uses `Stop`. Whether the main-agent Stop payload carries the reply is not documented and a live run has not shown it.

## Alternatives

*   *Shared store by default for every hook.* Rejected: per-project setups would lose project-local lessons and per-project `thumbgate compass`.
*   *Always create `.thumbgate/` per repo.* Rejected: it clutters repos the person did not choose, and scatters thumbs.
*   *Per-project stores under home keyed by a hash of the folder path.* Considered. It keeps projects apart and repos clean, but the gate and `compass` read `.thumbgate`, `.thumbgate-compat` or the legacy `~/.thumbgate/projects/<basename>` name, so it needs a new resolver rule and migration. The shared store is the smaller change; this stays open as a follow-up.
*   *A blocklist of mutating words (the first draft of this design).* Rejected after review: anything not on the list passes, which is weaker than the code it replaced.
*   *Allow-list the exact commands seen in the live test.* Rejected: `wc`, `head`, `stat` and other plain reads would be refused the same way. The chosen allowlist is by command word and flags, not exact commands.
*   *Drop the shell check and protect only file tools.* Rejected: `rm .kiro/hooks/*` is the obvious way to remove a hook.
*   *Store replies in the shared conversation window directly.* Rejected after review: a second Kiro window or an old reply would be folded into the wrong lesson, and a reply from a private repo could reach other projects.
*   *Read Kiro's chat history from disk.* Rejected: undocumented format and a file outside ThumbGate's store.
*   *A prompt-type hook that asks the model to summarise.* Rejected: it spends credits on every prompt.

## Risks and mitigations

*   *The Stop payload has no reply text.* Then `remember` stores nothing, records `stored:false`, and thumbs stay as today ("thumbs up" with no subject). Cost: one extra hook and one re-run of init. Fallback if a live run confirms it: remove the Stop entry in a follow-up and say plainly that the subject cannot be captured in Kiro.
*   *Privacy of kept replies.* Replies are redacted for secrets, kept per session for under a day, in a 0700 folder with 0600 files, and read back only by the same session's thumb. A lesson made from a reply is stored like any other lesson; `kiro-sync-steering --home` exports lessons, so a reader of that file sees reply text from the thumbed session only.
*   *Shared store is a high-value target.* Self-protect covers `.kiro` only; the agent could still write to `~/.thumbgate/kiro`. The same holds for project `.thumbgate/` today, and ThumbGate's own `self-protect-config` gate covers the lesson and rule files for the main CLI. This design does not widen or narrow that.
*   *Concurrency.* Two Kiro windows append to the same JSONL files with `appendFileSync`, as the existing hooks already do; reply files are per session.
*   *Hook latency.* Each Stop runs Node once and writes one small file.
*   *False refusals.* A command that names `.kiro` and uses anything outside the read list (`cp .kiro/x /tmp/`, `sed`, `awk`, any interpreter, any heredoc) is refused. A refusal costs one retry with a plainer command; a missed write would let the agent disable its own hook.

## Files

*   `scripts/kiro-hook-gate.js` (protected): `applySharedStore`, `KIRO_HOOKS_GLOBAL`, the `--global` option on `runKiroGate`, `runKiroCapture` and `runKiroRemember`, the read allowlist and `shellMayMutate`, `runKiroRemember`, `readKeptReply`, the `Stop` entry in `KIRO_HOOKS`.
*   `bin/cli.js`: `kiro-gate` and `kiro-capture` pass `--global`; new `kiro-remember` command; `writeKiroHooks` writes the global variant; the removal of the project copy accepts `kiro-remember` and `--global`.
*   `tests/kiro-hooks.test.js`: both storage modes, error paths, environment override, store permissions, the self-protect corpus, the Stop hook and session isolation.
*   `adapters/kiro/README.md`: explains `--global`, the shared store, the committed-copy case and the undo.
*   `docs/CLI-REFERENCE.md`: regenerated for `kiro-remember`.
*   `.changeset/kiro-global-hooks.md`, `.changeset/kiro-selfprotect-reads.md`, `.changeset/kiro-last-reply.md`: release notes.

## Detailed Implementation Plan

1.  `applySharedStore` as in Plan. Callers pass the payload's `cwd`, or `process.cwd()` when the payload is not parseable, and call it before any `recordHostEvent`.
2.  `KIRO_HOOKS_GLOBAL = {...KIRO_HOOKS, hooks: hooks.map(h => ({...h, action: {...h.action, command: command + ' --global'}}))}`; `writeKiroHooks` picks it when `global`. Undo for a person: delete `~/.kiro/hooks/thumbgate.json` (the README gives this line); `thumbgate uninstall` also removes it, and removes ThumbGate's hooks for other agents too. To go back to per-project hooks: delete the global file and run `thumbgate init --agent=kiro` in the project.
3.  Self-protect: the read list, flag checks and refusal rules exactly as in Plan, as module constants and two functions (`segmentIsRead`, `shellMayMutate`).
4.  `runKiroRemember` and `readKeptReply` as in Plan; the `kiro-remember` case in `bin/cli.js` reads fd 0, calls it, exits 0.
5.  Tests: (a) the global file holds the three commands with `--global` and plain `KIRO_HOOKS` has none; (b) a thumb in a folder with no store leaves the folder empty, also after bad JSON and a missing tool name, and writes under `~/.thumbgate/kiro`; the store is not group or world accessible; a `CLAUDE_PROJECT_DIR` from another project does not take the thumb; a folder with its own store keeps it; per-project capture still creates `.thumbgate/`; (c) the self-protect corpus (the plain reads pass; the refused forms include the bypasses above, a heredoc, redirects, globs, upper case, a working directory inside `.kiro`; `rm .keep` is not refused); (d) a Stop payload without reply text stores nothing, one with it makes only that session's next thumb carry the reply, another session's thumb does not, bad JSON exits 0 and prints nothing.
6.  Each PR stays a draft until release 1.105.0 is out and a live Kiro run confirms what the Stop payload carries; 6861 also waits for its own live run.

## Accepted trade-offs

*   The read list is short on purpose. `sed -n`, `awk`, `rg` and similar reads are refused when they name `.kiro`; the agent can use `cat`, `grep` and `find`.
*   Self-protect cannot see a write that goes through a script file (`python3 fix.py` where the file edits `.kiro`). Same limit as before; the person owns the hook file.
*   `thumbgate compass` run in a repo does not show Kiro counts kept in `~/.thumbgate/kiro`; run it with `THUMBGATE_FEEDBACK_DIR=~/.thumbgate/kiro` to see them.
*   Existing installs need `thumbgate init --agent=kiro --global` (or without `--global` for a project) again to receive the Stop hook.
*   The `response` payload key is read as a last resort and is a guess; if it carries something other than the reply, a lesson could carry that text. It is redacted and capped like the rest.
