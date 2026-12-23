# Kiro hooks, round two: shared store for global hooks, reads through self-protect, last reply on thumbs

*   **Author:** Claude (Elephant)
*   **Status:** Proposed
*   **Date:** 2026-12-23
*   **Brief:** [concepts_brief.md](reviews/2026-12-23-kiro-hook-hardening/concepts_brief.md)

## Overview

ThumbGate gates the tool calls an AI coding agent is about to run and stores a person's typed thumbs as lessons. Kiro, an AWS agent IDE and CLI, runs ThumbGate's hooks from a JSON file, `.kiro/hooks/thumbgate.json` in a project or `~/.kiro/hooks/thumbgate.json` for every folder (Kiro CLI V3 only). The first design, [2026-12-22-kiro-hooks.md](2026-12-22-kiro-hooks.md), added the gate hook (`thumbgate kiro-gate`) and the thumbs hook (`thumbgate kiro-capture`). This design covers what the first live Kiro test on 23 Dec 2026 showed.

Terms: *store* is the feedback directory that `resolveFeedbackDir` in `scripts/feedback-paths.js` returns (feedback log, host events, conversation window). *Self-protect* is the check in `scripts/kiro-hook-gate.js` that stops the agent from editing the ThumbGate hook file. *Global hooks* are the ones `thumbgate init --agent=kiro --global` writes to `~/.kiro/hooks`.

## Problem

1. A global hook fires in every folder Kiro opens. `resolveFeedbackDir` creates `<folder>/.thumbgate` when the folder has none, so each repo the person opens in Kiro collects a `.thumbgate/` folder of seven files, and the thumbs are scattered across repos.
2. Self-protect denied a command that only listed `.kiro/hooks` and read the feedback log. Its shell check matches words such as `find`, `install`, `cp` and `node -e` anywhere in the command, so ordinary reads are refused. The agent then cannot look at its own hooks to report on them.
3. A stored thumb says only "thumbs up". The Claude Code capture path adds what was rated from the Claude transcript file (`transcript_path`). Kiro's Prompt Submit hook passes the typed prompt and the session id, no earlier conversation, so the lesson has no subject.

## Goals

*   With `--global`, thumbs, gate counts and gate lessons for a folder with no store of its own live in one shared store, `~/.thumbgate/kiro`. No `.thumbgate/` appears in a repo that did not have one. A folder with its own store, or an explicit `THUMBGATE_FEEDBACK_DIR`, keeps using it. Per-project hooks behave as before.
*   Self-protect allows plain reads of `.kiro` (`ls`, `cat`, `grep`, `tail`, `find` without `-delete` or `-exec`, `git log`) and still refuses anything that writes, moves or deletes, including chained, wrapped, redirected, heredoc and inline-interpreter forms.
*   A thumb typed after an agent reply is stored with the end of that reply, when Kiro provides it.

## Non-Goals

*   Changing what the force-push and other gates match. A force push whose text sits where a shell would run it (after `;`, `&&`, `|`, in `bash -c`) stays blocked; this design does not touch `scripts/gates-engine.js`.
*   Reading Kiro's own chat storage or any file outside the ThumbGate store.
*   Making self-protect a sandbox. It stays best effort: the person owns the hook file and the CLI rewrites it.

## Plan

**Shared store.** `scripts/kiro-hook-gate.js` gets `applySharedStore(cwd, env)`. It returns at once when `THUMBGATE_FEEDBACK_DIR` is set. Otherwise it asks `resolveFeedbackDir({cwd})` for the folder's store and, if that directory does not exist yet, sets `env.THUMBGATE_FEEDBACK_DIR` to `~/.thumbgate/kiro`. The gate, capture and remember entry points call it only when run with `--global`. Because the variable is set in the hook's own process, the capture child that `runKiroCapture` spawns (`hook-auto-capture`, with `env: process.env`) and `gates-engine` both inherit it. `KIRO_HOOKS_GLOBAL` is `KIRO_HOOKS` with ` --global` appended to each command; `writeKiroHooks({global:true})` in `bin/cli.js` writes it to `~/.kiro/hooks/thumbgate.json`, and `init` removes this project's own copy so Kiro does not run each hook twice.

**Reads through self-protect.** `shellMayMutate(command)` replaces the verb-anywhere regex. It returns true for: a heredoc; any redirect that writes a file (anything except `/dev/null` and `2>&1`-style descriptors); a segment whose command word (after env assignments and wrappers such as `sudo`, `xargs`, `env`, `nohup`) is a mutating word (`rm mv cp tee truncate dd install ln chmod chown touch mkdir rsync patch eval source exec` and editors); a shell or interpreter with inline code (`bash -c`, `python3 -c`, `node -e`, `-` for stdin); `sed -i`, `perl -i`, `awk -i inplace`; `find` with `-delete`, `-exec`, `-execdir`, `-ok`, `-fprint*`; `git` with clean, checkout, restore, reset, stash, rm, mv, apply, am, switch, revert, rebase, merge, pull or cherry-pick. Segments split on `; & | ( ) { }`, newline, backtick and `$(`, with quote characters turned into spaces, so a command inside `bash -c '...'` or a substitution is read as its own segment. `selfProtectReason` still requires the command to name `.kiro` first. File-tool writes under `.kiro` stay denied with no exception.

**Last reply.** A third hook, trigger `Stop` (Kiro's Agent Stop), runs `thumbgate kiro-remember`. `runKiroRemember` reads the stdin JSON, takes the first non-empty string of `assistant_response`, `last_assistant_message`, `response`, keeps the last 1,500 characters and stores it with `recordConversationEntry` (`scripts/feedback-history-distiller.js`, author `assistant`, source `kiro_agent_stop`) in the resolved store. `hook-auto-capture` already reads the last eight conversation-window entries when it stores an explicit thumb, so the saved lesson carries the reply text ("The successful pattern was: ..."). If the payload has no reply text, nothing is stored. The hook prints nothing, always exits 0, and swallows every error, because a Stop hook's stdout is added to the agent's context and a failure must not change what the agent does.

Evidence for the payload fields: kiro-cli 3.14.0 contains the strings `assistant_response` and `USER_PROMPT` next to its hook payload fields (`session_id`, `tool_input`, `tool_response`); the Kiro hook types page documents `last_assistant_message` for Subagent Stop only. The `Stop` trigger name appears on the Kiro hooks page. Whether the main-agent Stop payload carries the reply is not documented, and a live Kiro run has not shown it.

## Alternatives

*   *Shared store by default for every hook.* Rejected: per-project setups would lose their project-local lessons and `thumbgate compass`, which reads project stores.
*   *Always create `.thumbgate/` per repo.* Rejected by the person (Igor, 23 Dec 2026): it clutters repos he did not choose.
*   *Allow-list the exact read commands seen in the live test.* Rejected: any other read (`wc`, `head`, `stat`) would be refused the same way.
*   *Drop the shell check and protect only the file tools.* Rejected: `rm .kiro/hooks/*` is the obvious way for an agent to remove its own hook.
*   *Read Kiro's chat history from disk for the thumb's subject.* Rejected: undocumented format and a file outside ThumbGate's store.
*   *A prompt-type hook (agent action) that asks the model to summarise.* Rejected: it spends credits on every prompt.

## Files

*   `scripts/kiro-hook-gate.js` (protected): `applySharedStore`, `KIRO_HOOKS_GLOBAL`, `--global` option on `runKiroGate` and `runKiroCapture`, `shellMayMutate`, `runKiroRemember`, the `Stop` entry in `KIRO_HOOKS`.
*   `bin/cli.js`: `kiro-gate` and `kiro-capture` pass `--global`; new `kiro-remember` command; `writeKiroHooks` writes the global variant; the removal of the project copy accepts `kiro-remember`.
*   `tests/kiro-hooks.test.js`: both storage modes, read and write cases for self-protect, the Stop hook.
*   `adapters/kiro/README.md`: explains `--global`, the shared store and the undo.
*   `docs/CLI-REFERENCE.md`: regenerated for `kiro-remember`.
*   `.changeset/kiro-global-hooks.md`, `.changeset/kiro-selfprotect-reads.md`, `.changeset/kiro-last-reply.md`: release notes.

## Detailed Implementation Plan

1.  `applySharedStore`: return `env.THUMBGATE_FEEDBACK_DIR` if set; else require `./feedback-paths`, call `resolveFeedbackDir({cwd, env})`; if `fs.existsSync` is true return `null`; else assign `env.THUMBGATE_FEEDBACK_DIR = path.join(os.homedir(), '.thumbgate', 'kiro')`. Any exception falls through to the shared store.
2.  `runKiroGate(stdin, {global})` and `runKiroCapture({..., global})` call it first (after the payload's `cwd` is known). `bin/cli.js` passes `process.argv.includes('--global')`.
3.  `KIRO_HOOKS_GLOBAL = {...KIRO_HOOKS, hooks: hooks.map(h => ({...h, action: {...h.action, command: command + ' --global'}}))}`; `writeKiroHooks` picks it when `global`.
4.  `shellMayMutate` exactly as in Plan, with the word lists as module constants; `selfProtectReason` calls `KIRO_NAME_RE.test(c) && shellMayMutate(c)`.
5.  `runKiroRemember(stdin, {global})` as in Plan; `kiro-remember` case reads fd 0, calls it, exits 0.
6.  Tests: (a) global init writes the three commands with `--global`, and plain `KIRO_HOOKS` has none; (b) a thumb in a folder with no store leaves the folder free of `.thumbgate/` and writes under `~/.thumbgate/kiro`, the gate counts there, a folder with `.thumbgate/` keeps using it, and per-project capture still creates `.thumbgate/`; (c) 9 read commands pass and 21 write, move, delete, chained, wrapped, redirected, heredoc and interpreter commands are refused; (d) a Stop payload with a reply makes the next thumb's lesson contain the reply, one without stores nothing, bad JSON exits 0.
7.  Each PR stays a draft until release 1.105.0 is out and a live Kiro run confirms the Stop payload carries the reply.

## Accepted trade-offs

*   `shellMayMutate` still refuses some harmless commands that name `.kiro` (for example `cp .kiro/x /tmp/`, any `python3 -c`, any command with a heredoc). A false refusal costs one retry; a missed write would let the agent disable its own hook.
*   Self-protect cannot see a write that goes through a script file (`python3 fix.py` where the file edits `.kiro`). The same limit applied before; the person owns the hook file.
*   The shared store means `thumbgate compass` run inside a repo does not show Kiro counts kept in `~/.thumbgate/kiro`. Run it with `THUMBGATE_FEEDBACK_DIR=~/.thumbgate/kiro` to see them.
*   Existing installs need `thumbgate init --agent=kiro` again to receive the Stop hook.
