# Kiro global hooks keep thumbs in one store per folder

*   **Author:** Claude
*   **Status:** Implemented in draft PR 6861
*   **Date:** 2026-12-23
*   **Brief:** [concepts_brief.md](reviews/2026-12-23-kiro-hook-hardening/concepts_brief.md) (its self-protect and last-reply parts are parked and not part of this design)

## Overview

ThumbGate checks the tool calls an AI coding agent is about to run, and stores a person's typed thumbs up or down as lessons. Kiro (an AWS agent IDE and CLI) runs ThumbGate's hooks from a JSON file: `.kiro/hooks/thumbgate.json` inside one project (read by the IDE and CLI), or `~/.kiro/hooks/thumbgate.json`, which applies to every folder (Kiro CLI V3 only). `thumbgate kiro-gate` runs before each tool call, and a non-zero exit blocks it. `thumbgate kiro-capture` runs when the person sends a prompt. The earlier design is [2026-12-22-kiro-hooks.md](2026-12-22-kiro-hooks.md).

Terms. *Store*: the feedback directory `resolveFeedbackDir` (`scripts/feedback-paths.js`) returns for a folder. It holds the feedback log, lessons, `host-events.jsonl` (counted by `thumbgate compass`) and the send-gate state. *Hold*: a pause a thumbs-down places on the rated action; an approval such as a thumbs-up or "go ahead" releases every hold in that store (`scripts/send-gate.js`). *Global hooks*: the file written by `thumbgate init --agent=kiro --global`. *Project copy*: the per-project hook file.

This design replaces an earlier one in this PR (a single shared `~/.thumbgate/kiro`). Code review found that projects sharing one store release each other's holds, mix each other's lessons, and that removing the project copy left the IDE with no hooks. The shared store was never released or merged, so no user data needs migrating.

## Problem

A global hook fires in every folder Kiro opens. With no store in that folder, the first thumb or gate check creates `<folder>/.thumbgate`, so every repo opened in Kiro collects files.

## Goals

*   With `--global`, a folder with no store of its own gets its own store under `~/.thumbgate/kiro/<id>`, private to the user (mode 0700), and no file appears in the folder.
*   One folder's approval never releases another folder's hold.
*   A folder, or its repo root, with its own store keeps using it; an explicit `THUMBGATE_FEEDBACK_DIR` wins.
*   `thumbgate holds`, run in the folder, reads the same store as the hooks.
*   The project copy stays, and nothing runs twice.

## Non-Goals

*   Following a moved or renamed folder to its old store.
*   Showing these stores in `thumbgate compass`.
*   Changing which commands the gates block (`scripts/gates-engine.js` is untouched).
*   Making the send-gate state file safe for two windows on the same folder (unchanged from per-project use).

## Plan

`scripts/kiro-hook-gate.js` gets one function that decides the store, `selectKiroStore(cwd, env)`. It creates and changes nothing and returns `{dir, kind}`:

1.  `explicit`: `THUMBGATE_FEEDBACK_DIR` is set.
2.  `project`: the store `resolveFeedbackDir` returns for the folder exists. `CLAUDE_PROJECT_DIR` and `THUMBGATE_PROJECT_DIR` are ignored, so a project another tool exported cannot redirect it. If `resolveFeedbackDir` throws (a data scope), it returns this kind with no `dir`, and nothing is changed.
3.  `repo`: Kiro is in a subfolder and the repo root has `.thumbgate`, `.thumbgate-compat` or `.claude/memory/feedback`.
4.  `kiro`: otherwise `~/.thumbgate/kiro/<id>`, where `<id>` is the first 16 hex characters of the SHA-256 of the root's real path.

The root (`kiroProjectRoot`) is the nearest parent holding `.git`, searching at most 12 levels and stopping at the home folder; with none, the folder itself. A git worktree has a `.git` file, so it is its own root. Real paths mean a symlink to a folder names the same store.

`applySharedStore` calls it and, for `repo` and `kiro`, sets `THUMBGATE_FEEDBACK_DIR` in the hook's own process, which the capture child and `gates-engine` inherit. For `kiro` it also creates the directories with mode 0700. `runKiroGate` and `runKiroCapture` call it only with `--global`, including on the error paths, before any host event is written.

`projectHookCovers(cwd)` is true when the folder or its root has `.kiro/hooks/thumbgate.json` whose every command is `thumbgate kiro-gate` or `thumbgate kiro-capture`. With `--global`, the gate then allows and the capture prints nothing, leaving the work to the project copy. `init --agent=kiro --global` no longer deletes the project copy.

In `bin/cli.js`, `holdsCommand` uses the `repo` store, or the `kiro` store when it already exists, and otherwise `resolveFeedbackDir` as before.

Undo: delete `~/.kiro/hooks/thumbgate.json`.

## Alternatives

*   *One shared store for all folders* (the earlier design). Rejected: approvals release other projects' holds and lessons cross projects.
*   *Always create `.thumbgate/` per repo.* Rejected: it writes into repos the person did not choose.
*   *Delete the project copy to avoid double runs* (the earlier design). Rejected: the IDE reads only the project copy.

## Risks and mitigations

*   *The global hook steps aside and the project copy does not run* (disabled in Kiro, or `thumbgate` missing for that surface). Then that folder has no gate. The check requires every command in the file to be ThumbGate's, but it does not read `enabled`. Accepted; a follow-up can require `enabled: true`.
*   *Moved or renamed folder*: it starts an empty store; the old one stays on disk, unused. Documented in the README.
*   *Same user can read*: any agent running as the person can read every store. `selfProtectReason` guards only `.kiro/hooks`.
*   *Two windows on one folder* append to the same JSONL files; `send-gate` and the summary file are read-modify-write and not atomic, as in per-project use today.
*   *Data scope*: in a data scope whose feedback directory does not exist yet, `resolveFeedbackDir` returns without throwing and the `kiro` store can be created outside the scope. Whether a Kiro hook ever runs with a scope set is not verified.
*   *`thumbgate holds off` in a storeless folder that has no Kiro store yet* creates `<folder>/.thumbgate`, and hooks then use it.
*   *`kiro-sync-steering` and lesson search* run from the CLI in a storeless folder do not look in the `kiro` store.

## Files

*   `scripts/kiro-hook-gate.js` (protected): `selectKiroStore`, `applySharedStore`, `projectHookCovers`, `KIRO_HOOKS_GLOBAL`, the `--global` option.
*   `bin/cli.js`: `kiro-gate` and `kiro-capture` pass `--global`; `writeKiroHooks` writes the global file; `holdsCommand` uses the same store.
*   `tests/kiro-hooks.test.js`
*   `adapters/kiro/README.md`
*   `.changeset/kiro-global-hooks.md`

## Detailed Implementation Plan

1.  Code as in Plan. The gate uses the payload's `cwd` (or the process working folder when the payload cannot be parsed); capture uses the process working folder. Kiro is assumed, not verified, to run hooks in the workspace folder.
2.  Tests: global commands end in `--global`; a storeless folder stays empty, also after bad input, and its store is mode 0700; another tool's project variable does not redirect; a folder with its own store and a repo subfolder use those stores; two folders keep separate holds, approval in one releases nothing in the other, and `holds list` and `holds release` find the hook's store; subfolder, worktree, symlink and renamed folder map as described; the global hooks step aside where a project copy exists; four captures at once over two folders lose no line.
3.  Test evidence: `node --test tests/kiro-hooks.test.js tests/docs-health-check.test.js`, 35 pass, 0 fail (23 Dec 2026, local).
4.  The PR stays a draft until a live Kiro run uses this build with `--global`.

## Accepted trade-offs

*   `compass` does not show counts kept in the `kiro` stores; run it with `THUMBGATE_FEEDBACK_DIR` set to one.
*   The risks above are follow-ups, not fixed here.
*   "No file appears in a repo" covers hook runs only; `init` writes `.kiro/settings/mcp.json` and the steering file.
