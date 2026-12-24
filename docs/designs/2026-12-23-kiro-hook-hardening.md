# Kiro global hooks keep thumbs in one store per project root

*   **Author:** Claude
*   **Status:** Implemented in draft PR 6861. It must not be merged or released before PR 6909.
*   **Date:** 2026-12-23
*   **Brief:** [concepts_brief.md](reviews/2026-12-23-kiro-hook-hardening/concepts_brief.md) (its self-protect read and last-reply parts are parked and not part of this design)

## Overview

ThumbGate checks the tool calls an AI coding agent is about to run, and stores a person's typed thumbs up or down as lessons. Kiro (an AWS agent IDE and CLI) runs ThumbGate's hooks from a JSON file: `.kiro/hooks/thumbgate.json` inside one project (the *project copy*, read by the IDE and CLI), or `~/.kiro/hooks/thumbgate.json`, which applies to every folder (the *global hooks*, Kiro CLI V3 only). `thumbgate kiro-gate` runs before each tool call, and a non-zero exit blocks it. `thumbgate kiro-capture` runs when the person sends a prompt. [2026-12-22-kiro-hooks.md](2026-12-22-kiro-hooks.md) added these two hooks.

Terms:

*   *Store*: a directory holding one project's feedback log, lessons, hook-run log (`host-events.jsonl`, counted by the `thumbgate compass` report) and send-gate state.
*   *Project root*: the nearest parent of the opened folder that holds `.git`, else the opened folder.
*   *Own store*: `.thumbgate/`, `.thumbgate-compat/` or `.claude/memory/feedback/` inside the folder or its project root.
*   *Hold*: a record a thumbs-down places on the rated action. By default a hold only warns the agent; `THUMBGATE_HARD_BLOCK_GATES=thumbs-down-hold` makes it block. An approval ("thumbs up", "go ahead", `thumbgate holds release`) releases every hold in that store. `thumbgate holds off` switches holds off for a store.
*   *Data scope*: ThumbGate's tenant mode (`scripts/feedback-scope.js`), where all data must stay inside one directory.

An earlier version of this design, in this same PR, used one shared `~/.thumbgate/kiro` for all folders and deleted the project copy. Review found that projects then release each other's holds and mix lessons, and that the IDE was left with no hooks. That version was never released, so no data needs migrating.

## Problem

Global hooks fire in every folder Kiro opens. With no store there, the first thumb or gate check creates `<folder>/.thumbgate`, so every repo opened in Kiro collects files.

## Goals

*   With `--global`, a project root with no own store gets one under `~/.thumbgate/kiro/<id>`, private to the user (mode 0700), and no file appears in the folder.
*   One project root's approval never releases another's hold.
*   Adding a project copy later never abandons holds the global hooks placed.
*   A project with its own store keeps using it; an explicit `THUMBGATE_FEEDBACK_DIR` wins.
*   `thumbgate holds`, run by the person in the folder, sees the holds the hooks placed and never reaches another project's.
*   The project copy stays, and the global hooks never silence a check the project copy does not do.
*   Kiro's file tools, and shell commands that plainly change a per-project-root store, are stopped. This is a text match, not a sandbox.

## Non-Goals

*   Following a moved or renamed folder to its old store.
*   Showing these stores in `thumbgate compass`.
*   Deciding whether an agent may lift holds or relax ThumbGate's checks. That rule is the same for every agent and is changed separately in PR 6909, which this PR depends on.
*   Making the send-gate state file safe for two windows on the same folder (as in per-project use today).

## Plan

**Choosing the store.** `selectKiroStore(cwd, env)` in `scripts/kiro-hook-gate.js` creates nothing and returns `{dir, kind}`, in this order:

1.  `explicit`: `THUMBGATE_FEEDBACK_DIR` is set.
2.  `none`: a data scope or `RAILWAY_VOLUME_MOUNT_PATH` is set. The hooks change nothing.
3.  `kiro`: `~/.thumbgate/kiro/<id>` already exists. `<id>` is the first 16 hex characters of the SHA-256 of the project root's real path. It stays chosen even if an own store appears later, so holds are not abandoned.
4.  `own`: the opened folder, then the project root, has an own store. The home folder's `.thumbgate` is ThumbGate's global directory and never counts.
5.  `kiro`: otherwise, the new `~/.thumbgate/kiro/<id>`.

It never uses `resolveFeedbackDir`'s other fallbacks (the last active project, or a legacy store matched by folder name), because they can give two folders one store. The project root search goes at most 12 levels up and stops at the home folder. A git worktree has a `.git` file, so it is its own project root. Sibling subfolders of one project root share a store.

`applySharedStore` removes `CLAUDE_PROJECT_DIR` and `THUMBGATE_PROJECT_DIR` from the hook's own environment and sets `THUMBGATE_FEEDBACK_DIR` to the chosen directory, which the capture child process and `gates-engine` inherit. Only for `kiro` does it create directories and set mode 0700. `runKiroGate` and `runKiroCapture` reach it through `useKiroStore(cwd, global)`, including on error paths, before any hook-run line is written. With `--global` it always applies the choice. Without it (the project copy) it applies only when a `kiro` store already exists for the project root, so a project copy added after the global hooks keeps the same holds and lessons.

**Stepping aside.** `projectHookCovers(cwd, 'gate' | 'capture')` is true only when the opened folder's own project copy has that job's hook: the right trigger (`PreToolUse` or `UserPromptSubmit`), the exact command, not `enabled: false`, no `matcher`. It does not look at parent folders. When true, the global gate allows and the global capture prints nothing. The error paths do not check it, so bad input can be denied by both copies. `init --agent=kiro --global` no longer deletes the project copy. Where no `kiro` store exists, the project copy behaves as before this PR: it uses `resolveFeedbackDir` and creates `<folder>/.thumbgate` on first write.

**Protecting the stores.** `selfProtectReason` (the Kiro gate's check that stops the agent editing ThumbGate's hooks) also denies writes, edits, and changing shell commands that name `.thumbgate/kiro` or the whole `~/.thumbgate`. Reading stays allowed. The store check runs before the allowance for read-only commands that name Kiro's hooks (added on main in #6871), so that allowance does not open store writes. Like the hooks check, it is a text match and not a sandbox: a change made indirectly, through a script, a variable or another program, is not detected.

**After a thumbs-down.** The hook asks the agent to ask "What should I do instead?". In a `kiro` store it does not ask the agent to save the answer, because no MCP server or CLI capture points at that store and the answer would land somewhere else.

**`thumbgate holds`.** `holdsCommand` in `bin/cli.js` asks `kiroHoldStores(cwd)` which stores to cover. It returns nothing, and the command reads the one store `resolveFeedbackDir` gives, as before, except in two cases:

1.  A `kiro` store exists for the project root. The command covers it, plus the opened folder's or project root's own store when there is one. It does not add another project's fallback store.
2.  The choice is the project root's own store, the opened folder has none, and no project variable is exported. The command covers the root's store.

`list`, `release`, `wait`, `off` and `on` cover every store returned.

Undo: delete `~/.kiro/hooks/thumbgate.json`.

## Alternatives

*   *One shared store for all folders.* Rejected: approvals release other projects' holds and lessons cross projects.
*   *Always create `.thumbgate/` per repo.* Rejected: writes into repos the person did not choose.
*   *Delete the project copy to avoid double runs.* Rejected: the IDE reads only the project copy.
*   *The project copy ignores the `kiro` stores and keeps to `resolveFeedbackDir`.* Rejected: adding a project copy would silently abandon that folder's holds and lessons.
*   *The project copy always uses a `kiro` store.* Rejected: it moves data for people who never asked for global hooks. It shares a `kiro` store only where the global hooks already started one.

## Risks and mitigations

*   *The project copy is present but Kiro does not run it*, or `thumbgate` is not on PATH for it: that folder has no gate. Accepted; both copies call the same command.
*   *The answer to "What should I do instead?" is not saved* in a `kiro` store. The thumb and its hold are.
*   *Moved or renamed folder*: it starts an empty store; the old one stays, unused. In the README.
*   *Same user can read and, from outside Kiro's tools, change every store.* Indirect changes from inside Kiro are not detected either, and were not tested.
*   *Two windows on one folder* append to the same JSONL files; the send-gate state and summary files are read-modify-write and not atomic, as in per-project use today.
*   *`kiro-sync-steering` and lesson search* run from the CLI in a storeless folder do not look in the `kiro` store.
*   *A shell with `CLAUDE_PROJECT_DIR` set*, in a folder with no `kiro` store: `holds` acts on that project's store, as it did before.
*   *`holds off` or `on` in a folder with no store at all* writes `<folder>/.thumbgate`, as before this PR.

## Files

*   `scripts/kiro-hook-gate.js` (protected): `selectKiroStore`, `applySharedStore`, `useKiroStore`, `kiroHoldStores`, `projectHookCovers`, the store self-protect check, `KIRO_HOOKS_GLOBAL`, the `--global` option.
*   `bin/cli.js`: `kiro-gate` and `kiro-capture` pass `--global`; `writeKiroHooks` writes the global file; `holdsCommand` covers the stores `kiroHoldStores` returns.
*   `tests/kiro-hooks.test.js`
*   `adapters/kiro/README.md`
*   `.changeset/kiro-global-hooks.md`

## Detailed Implementation Plan

1.  Code as in Plan. The gate uses the payload's `cwd` (or the process working folder when the payload cannot be parsed); capture uses the process working folder. Kiro is assumed, not verified, to run hooks in the workspace folder.
2.  Tests: global commands end in `--global`; a storeless folder stays empty, also after bad input, and its store is mode 0700; another tool's project variable does not redirect; own stores are used, also from a repo subfolder; same-named folders, the home folder and a later `.thumbgate/` do not change or share stores; two folders keep separate holds and `holds list` and `release` find them; a project copy added later keeps those holds, and `holds` never reaches another project; subfolder, worktree, symlink and renamed folder map as described; the global hooks step aside only for an enabled, correctly triggered project copy in the opened folder; store writes are denied and reads allowed; four captures at once over two folders lose no line.
3.  Test evidence, after merging main: `kiro-hooks`, `kiro-init`, `kiro-false-positives`, `kiro-thumbs-loop`, `cli` and `package-boundary`, 157 pass, 0 fail (23 Dec 2026 ET, local). Not covered by a test: the data scope and volume branches, and the 12-level cap.
4.  The PR stays a draft until PR 6909 is merged and a live Kiro run uses this build with `--global`.

## Accepted trade-offs

*   `compass` does not show counts kept in the `kiro` stores; run it with `THUMBGATE_FEEDBACK_DIR` set to one.
*   The risks above are not fixed here.
*   "No file appears in a repo" covers hook runs only; `init` writes `.kiro/settings/mcp.json`, the steering file and `.thumbgate/` in the folder it runs in.
