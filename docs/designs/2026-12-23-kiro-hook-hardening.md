# Kiro global hooks keep thumbs in one shared store

*   **Author:** Claude (the design-writing agent; reviewers are fresh subagents)
*   **Status:** Implemented in draft PR 6861, pending review
*   **Date:** 2026-12-23
*   **Brief:** [concepts_brief.md](reviews/2026-12-23-kiro-hook-hardening/concepts_brief.md) (its self-protect and last-reply parts are parked and not part of this design)

## Overview

ThumbGate gates the tool calls an AI coding agent is about to run, and stores a person's typed thumbs up or down as lessons. Kiro (an AWS agent IDE and CLI) runs ThumbGate's hooks from a JSON file: `.kiro/hooks/thumbgate.json` inside one project, or `~/.kiro/hooks/thumbgate.json`, which applies to every folder (Kiro CLI V3 only; the IDE reads the project file). The earlier design, [2026-12-22-kiro-hooks.md](2026-12-22-kiro-hooks.md), added two hooks: `thumbgate kiro-gate` (runs before each tool call; a non-zero exit blocks it) and `thumbgate kiro-capture` (runs when the person sends a prompt and stores a typed thumb). This design covers one finding of the first live Kiro test on 23 Dec 2026: a global hook runs in every folder, and by default would create a `.thumbgate/` store in each one.

Terms. *Store*: the feedback directory that `resolveFeedbackDir` in `scripts/feedback-paths.js` returns for a folder; it holds the feedback log, lessons, `host-events.jsonl` (one line per hook run, counted by `thumbgate compass`) and more. `resolveFeedbackDir` only computes a path; it creates nothing. The hooks themselves create `<folder>/.thumbgate` on their first write when no store exists. *Data scope*: ThumbGate's tenant mode, where `assertScopedDataPath` forbids reading or writing outside a scope's directory. *Global hooks*: the file written by `thumbgate init --agent=kiro --global`. *Protected file*: a file listed in `config/design-review-policy.json`; editing 20 or more lines of one requires this design review. *Live test*: on 23 Dec 2026 a person typed `thumbs up` in the real Kiro app, with the hook file written by PR 6861's build calling released 1.104.0; the capture hook ran and stored the thumb, and the gate refused a force-push text. That test did not exercise the store code in this design.

Release scope: PR 6861 ships after release 1.105.0 and stays a draft until then. This design does not include the read allowlist for self-protect or the last-reply hook; those are parked (see `reviews/2026-12-23-kiro-hook-hardening/PARKED.md` on branch `claude/kiro-last-reply`).

## Problem

A global hook fires in every folder Kiro opens. With no store in that folder, the first thumb or gate check creates `<folder>/.thumbgate` (seven files), so every repo opened in Kiro collects clutter and the person's thumbs are scattered across repos.

## Goals

*   With `--global`, thumbs, host events and gate lessons for a folder that has no store of its own go to one shared store, `~/.thumbgate/kiro`, private to the user (mode 0700).
*   No file appears in a repo that had no store, including after bad JSON or a payload with no tool name.
*   A folder (or the repo containing it) with its own store, or an explicit `THUMBGATE_FEEDBACK_DIR`, keeps using it. Per-project hooks behave exactly as before.
*   Success measures: after thumbs and gate calls in five fresh folders, zero new files in those folders; the shared store directory is not readable by group or others.

## Non-Goals

*   Keeping projects apart inside the shared store (see Risks: it mixes projects).
*   Moving data already in project `.thumbgate/` folders.
*   Changing which commands the gates block (`scripts/gates-engine.js` is untouched).

## Plan

`scripts/kiro-hook-gate.js` gets `applySharedStore(cwd, env)`, called first by `runKiroGate` and `runKiroCapture` (before any host event is written, so also on the bad-JSON and missing-tool-name error paths) only when the hook command was run with `--global`. In order:

1.  If `env.THUMBGATE_FEEDBACK_DIR` is set, return it: an explicit choice wins.
2.  Delete `CLAUDE_PROJECT_DIR` and `THUMBGATE_PROJECT_DIR` from the hook's own environment, so the folder Kiro opened decides, not a project another tool exported.
3.  Ask `resolveFeedbackDir({cwd, env})` for the folder's store. If that directory exists, return `null` and change nothing. If it throws (a data scope forbids the path, or it is unreadable), also return `null` and set nothing. Known gap: in a data scope whose feedback directory does not exist yet, `resolveFeedbackDir` returns that path without throwing, `applySharedStore` finds nothing there and carries on to step 4 or 5, which can create the shared store outside the scope. Whether a Kiro hook process ever runs with a data scope set is not verified; the fix (check the scope explicitly and return `null` first) is a follow-up, listed under Accepted trade-offs.
4.  Walk up at most 12 parent folders from `cwd`, stopping at the home folder or the filesystem root, and look only at the nearest parent that contains `.git` (an unrelated parent such as `/tmp` never counts). If that repo root has `.thumbgate`, `.thumbgate-compat` or `.claude/memory/feedback`, set `THUMBGATE_FEEDBACK_DIR` to it and return it. This keeps a Kiro window opened in a repo subfolder on the repo's own store.
5.  Otherwise create `~/.thumbgate/kiro` with mode 0700, `chmod` it to 0700 (an older wider folder is tightened), set `THUMBGATE_FEEDBACK_DIR` to it and return it.

Because the variable is set in the hook's own process, the capture child that `runKiroCapture` spawns (`hook-auto-capture`, with `env: process.env`) and `gates-engine` inherit it.

`KIRO_HOOKS_GLOBAL` is `KIRO_HOOKS` with ` --global` appended to each hook command. `writeKiroHooks({global:true})` in `bin/cli.js` writes it to `~/.kiro/hooks/thumbgate.json` and removes this project's own ThumbGate hook file when every hook in it has a command matching `^thumbgate kiro-(gate|capture)$` (the project form, without `--global`), so Kiro does not run each hook twice. That removal is done by `removeOwnWorkspaceKiroHooks` and runs only from the full `thumbgate init --agent=kiro --global`, not from `--wire-hooks --global`, and not when the working folder is the home folder. With `--wire-hooks --global` an old project file stays and Kiro runs both copies; the project copy then creates `.thumbgate/` in that repo. `init` cannot tell who wrote a project file: a committed `.kiro/hooks/thumbgate.json` whose commands match is also removed, which shows as a deleted file in `git status`; the README says so. A project hook file with other commands stays, and Kiro then runs both.

If a repo later gets its own store (for example Claude Code runs there), hooks in that repo use it from then on; earlier thumbs stay in the shared store.

Undo: delete `~/.kiro/hooks/thumbgate.json` (the README gives this line), or run `thumbgate uninstall`, which also removes ThumbGate's hooks for the other agents (Claude Code, Cursor, Gemini). To return to per-project hooks, delete the global file and run `thumbgate init --agent=kiro` in the project.

## Alternatives

*   *Shared store for every hook, per-project too.* Rejected: per-project setups would lose project-local lessons and per-project `thumbgate compass`.
*   *Always create `.thumbgate/` per repo.* Rejected: clutters repos the person did not choose and scatters thumbs.
*   *A per-folder store under home, keyed by a hash of the folder path.* Keeps projects apart and repos clean. Review showed it is a small change inside `applySharedStore` (set `THUMBGATE_FEEDBACK_DIR` to `~/.thumbgate/kiro/<hash of the folder or repo root>`; the gate and the capture child inherit it, so no resolver change is needed), and it would remove the mixing described below. It is not in this PR to keep the change small and close to what the live run exercised; it is the recommended next step. `compass` run from a repo would still not show those counts.

## Risks and mitigations

*   *The shared store mixes projects.* Every folder without its own store writes its feedback log, lessons, host events and conversation window into the same directory. Lessons made from one private repo can therefore be returned by the gate and by lesson search in another folder that has no store. Mitigations: the store is mode 0700 and under the person's home; thumbs carry their project key where the existing code adds one; anyone who needs separation uses per-project hooks (no `--global`). Not mitigated: gate lessons are not filtered by project for this store, and the agent runs as the same user, so any agent can read `~/.thumbgate/kiro/feedback-log.jsonl` and `host-events.jsonl` with an ordinary file read and send another project's lessons to the model provider; `selfProtectReason` guards only `.kiro/hooks`. The README states the mixing.
*   *`kiro-sync-steering --home`* copies up to 20 lessons of whichever store the command resolves into `~/.kiro/steering`, which Kiro loads into every session, with no project filter. Run in a repo with its own store it exports that repo's lessons; run with `THUMBGATE_FEEDBACK_DIR=~/.thumbgate/kiro` it exports lessons from several projects. This design does not change that command.
*   *A thumb dropped under a data scope.* Intended (step 3).
*   *Concurrency.* Two Kiro windows append to the same JSONL files with `appendFileSync`, as the existing hooks already do. `scripts/feedback-loop.js` also overwrites the summary file with `writeFileSync`, a read-modify-write that is not atomic. Before this change only sessions in one project shared it; now every Kiro window in a folder with no store does, so a lost update to the summary is more likely. Not verified for the other writers (rules file, SQLite, lessons).
*   *Edge cases of the store lookup (existing behaviour, not changed here).* A nested repo or submodule with no store of its own takes the parent repo's store (the walk starts at the parent of `cwd`). A `cwd` of the home folder, `/` or a missing folder makes `resolveProjectDir` prefer the last active project, whose store the hook then uses, and `noteActiveProject` records that project's path under `~/.thumbgate/runtime`. The legacy store `~/.thumbgate/projects/<basename>` matches on folder name alone. If `mkdir` or `chmod` of the shared store fails, the hook goes on writing there; files inside use the default umask, so only the directory mode protects them. `RAILWAY_VOLUME_MOUNT_PATH` is not treated as explicit by step 1.
*   *The shared store is a target.* The agent could write to `~/.thumbgate/kiro`; the same is true of project `.thumbgate/` today, and ThumbGate's `self-protect-config` gate covers the lesson and rule files for the main CLI. This design neither widens nor narrows that.

## Files

*   `scripts/kiro-hook-gate.js` (protected): `applySharedStore`, `KIRO_HOOKS_GLOBAL`, the `--global` option on `runKiroGate` and `runKiroCapture`.
*   `bin/cli.js`: `kiro-gate` and `kiro-capture` pass `--global` (capture uses the process working folder, not the `cwd` in the payload; the gate uses the payload's); `writeKiroHooks` writes the global variant and removes the project copy.
*   `tests/kiro-hooks.test.js`: storage modes, error paths, environment override, store permissions, repo subfolder, own-store folder, per-project mode.
*   `adapters/kiro/README.md`: explains `--global`, the shared store, the project-file removal, the mixing and the undo.
*   `.changeset/kiro-global-hooks.md`: release note.

## Detailed Implementation Plan

1.  `applySharedStore` as in Plan. The gate passes the payload's `cwd` (or `process.cwd()` when the payload is not parseable); capture passes `process.cwd()`. Kiro is assumed, not verified, to run both hooks in the workspace folder.
2.  `KIRO_HOOKS_GLOBAL = {...KIRO_HOOKS, hooks: KIRO_HOOKS.hooks.map(h => ({...h, action: {...h.action, command: h.action.command + ' --global'}}))}`; `writeKiroHooks` picks it when `global`.
3.  Tests: (a) the global file's commands end in `--global` and plain `KIRO_HOOKS` has none; (b) a thumb in a folder with no store leaves that folder empty, also after bad JSON and a missing tool name, and writes under `<home>/.thumbgate/kiro`; the store is not group or world accessible; a `CLAUDE_PROJECT_DIR` from another project does not take the thumb; a folder with its own store keeps it; a repo subfolder with `.git` and `.thumbgate` at the root uses that store; per-project capture still creates `.thumbgate/`. Not covered by a test: an explicit `THUMBGATE_FEEDBACK_DIR` (the tests delete it), a data scope, tightening an older wider folder, the 12-parent cap, stopping at the home folder, and a nested repo.
4.  Test evidence so far: `node --test tests/kiro-hooks.test.js` on this branch, 23 pass, 0 fail (23 Dec 2026, local).
5.  The PR stays a draft until 1.105.0 is out and a live Kiro run uses this build with `--global`.

## Accepted trade-offs

*   `thumbgate compass` run in a repo does not show Kiro counts kept in `~/.thumbgate/kiro`; run it with `THUMBGATE_FEEDBACK_DIR=~/.thumbgate/kiro` to see them.
*   Existing installs need `thumbgate init --agent=kiro --global` again to switch.
*   The shared store mixes projects (Risks); separation by folder hash is the recommended follow-up.
*   The data-scope gap, the untested branches above, the nested-repo and home-folder edge cases and the non-atomic summary write are follow-ups, not fixed here.
*   The goal "no file appears in a repo" covers hook runs only; `init` itself still writes project `.kiro/settings/mcp.json` and the steering file.

<!-- design-review
verdict: GO
doc_sha256: d40c5ca46daafe50435786f003342b25f37747c21a2f93247192745564233cde
author_run: session_01XTbxEaSJge7JiiZNMoTyWE
stamped_at: 2026-12-23T18:03:48Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-23-kiro-hook-hardening/comprehension.md
report_sha256 comprehension: 89953bf3de9c2c0ce0a40b975f98aa8fb0ca74dac168c7e161205731fb7db781
review adversarial: docs/designs/reviews/2026-12-23-kiro-hook-hardening/adversarial.md
report_sha256 adversarial: f89b1201c08bf629942dac5c14bc1bfcb41d083c3e52f234da29a5338ecad25d
review readiness: docs/designs/reviews/2026-12-23-kiro-hook-hardening/readiness.md
report_sha256 readiness: 236c08ea558088dd03cf705d927d9dc0e47aad1c0d6c62c32c2c036d942a3cfe
-->
