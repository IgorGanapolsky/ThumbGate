# Kiro global hooks keep thumbs in one store per opened folder

*   **Author:** Claude
*   **Status:** Implemented in draft PR 6861. It must not be merged or released before PR 6909.
*   **Date:** 2026-12-23
*   **Brief:** [concepts_brief.md](reviews/2026-12-23-kiro-hook-hardening/concepts_brief.md) (its self-protect read and last-reply parts are parked and not part of this design)

## Overview

This change adds `thumbgate init --agent=kiro --global`, so that a person's typed thumbs and ThumbGate's checks work in every folder Kiro CLI opens, without running `init` in each one and without adding files to those folders.

ThumbGate checks the tool calls an AI coding agent is about to run, and stores a person's typed thumbs up or down as lessons. Kiro (an AWS agent IDE and CLI) runs ThumbGate's hooks from a JSON file: `.kiro/hooks/thumbgate.json` inside one project (the *project copy*, read by the IDE and CLI), or `~/.kiro/hooks/thumbgate.json`, which applies to every folder (the *global hooks*, Kiro CLI V3 only). `thumbgate kiro-gate` runs before each tool call, and a non-zero exit blocks it. `thumbgate kiro-capture` runs when the person sends a prompt. The project copy's commands are those two; the global ones add `--global`. [2026-12-22-kiro-hooks.md](2026-12-22-kiro-hooks.md) added the two hooks.

Terms:

*   *Store*: a directory holding one project's feedback log, lessons, hook-run log (`host-events.jsonl`, counted by the `thumbgate compass` report) and hold records (the *send-gate state*).
*   *Opened folder*: the folder Kiro is working in, by its real path.
*   *Own store*: `.thumbgate/`, `.thumbgate-compat/` or `.claude/memory/feedback/` inside the opened folder. The home folder's `.thumbgate` is ThumbGate's global directory and never counts.
*   *Kiro store*: `~/.thumbgate/kiro/<id>`, where `<id>` is the first 16 hex characters of the SHA-256 of the opened folder's real path.
*   *Usual store*: what `resolveFeedbackDir` (`scripts/feedback-paths.js`) returns, as every ThumbGate command does today: an explicit variable, else the project's own store, else fallbacks such as a store under `~/.thumbgate/projects` matched by folder name, or the last active project.
*   *Hold*: a record a thumbs-down places on the rated action. By default a hold only warns the agent; `THUMBGATE_HARD_BLOCK_GATES=thumbs-down-hold` makes it block. An approval ("thumbs up", "go ahead", `thumbgate holds release`) releases every hold in that store. `thumbgate holds off` switches holds off for a store.
*   *Data scope*: ThumbGate's tenant mode (`scripts/feedback-scope.js`), where all data must stay inside one directory.

An earlier version of this design, in this same PR, used one shared store for all folders and deleted the project copy; a later one keyed stores on the repository root. Review rejected both. Neither was released, so no data needs migrating.

## Problem

Global hooks fire in every folder Kiro opens. With no store there, the first thumb or gate check creates `<folder>/.thumbgate`, so every repo opened in Kiro collects files.

## Goals

*   With `--global`, an opened folder with no own store and no project copy gets a Kiro store, private to the user (mode 0700), and the hooks add no file to the folder.
*   Two folders with Kiro stores never share holds or lessons, subfolders included.
*   A folder that has a Kiro store keeps it, including after a project copy or a `.thumbgate/` is added.
*   A folder with an own store and no Kiro store keeps using the own store, whatever Kiro does in other folders.
*   An explicit `THUMBGATE_FEEDBACK_DIR` wins.
*   `thumbgate holds`, run by the person in the opened folder, sees that folder's Kiro store and never reads another folder's Kiro store.
*   Kiro's file tools, and shell commands that plainly change a Kiro store, are stopped. This is a text match, not a sandbox.

## Non-Goals

*   Following a moved or renamed folder to its old store.
*   Sharing one store between a repository root and its subfolders.
*   Showing Kiro stores in `thumbgate compass`.
*   Merging a Kiro store with what the MCP server, the CLI or other agents write in the folder.
*   Deciding whether an agent may lift holds or relax ThumbGate's checks. That rule is the same for every agent and is changed separately in PR 6909, which this PR depends on.
*   Making the send-gate state safe for two windows on the same folder (as in per-project use today).

## Plan

**Choosing the store.** `selectKiroStore(cwd, env)` in `scripts/kiro-hook-gate.js` creates nothing and returns `{dir, kind}`, in this order:

1.  `explicit`: `THUMBGATE_FEEDBACK_DIR` is set.
2.  `none`: a data scope or `RAILWAY_VOLUME_MOUNT_PATH` (the hosted service's mounted data volume) is set. No store is chosen: the gate and capture still run, with the usual store.
3.  `kiro`: the opened folder's Kiro store already exists.
4.  `own`: the opened folder has an own store.
5.  `kiro`: otherwise, the new Kiro store.

Only the opened folder is looked at. So no run in one folder can create a store that changes what another folder reads.

`applySharedStore` removes `CLAUDE_PROJECT_DIR` and `THUMBGATE_PROJECT_DIR` from the hook's own environment and, unless the kind is `none`, sets `THUMBGATE_FEEDBACK_DIR` to the chosen directory, which the capture child process and the gate engine inherit. Only for `kiro` does it create directories and set mode 0700. `runKiroGate` and `runKiroCapture` reach it through `useKiroStore(cwd, global)`, including on error paths, before any hook-run line is written. With `--global` it always applies the choice. Without it (the project copy) it applies only when the folder's Kiro store already exists. Where none exists, the project copy behaves as before this PR: it uses the usual store and creates `<folder>/.thumbgate` on first write.

**Stepping aside.** The global gate and capture step aside only when the opened folder's project copy does the job now, and already did the first time the global hooks saw this Kiro session. Kiro may not load a hook file added while a session runs, so a copy that appears later does not silence the global hooks. `stepsAside(cwd, kind, sessionId)` records both answers once per session and folder in `~/.thumbgate/kiro/sessions/<hash>` (written with an exclusive create, under the protected store root) and reads that record afterwards. Every global prompt and tool call reaches it, so the record is made at the first prompt, before the agent can run a tool. It answers no, so the global hook runs, when there is no session id, under a data scope or mounted volume, or when the record cannot be read. `projectHookCovers(cwd, 'gate' | 'capture')` is true only when the opened folder's own project copy declares that job: the right trigger (`PreToolUse` or `UserPromptSubmit`), the exact command, not `enabled: false`, no `matcher`. It does not look at parent folders. When the global hooks step aside, the gate allows and the capture prints nothing, so that Kiro CLI does not check and store everything twice. When both run, both check the call, and the capture's existing event claim (`scripts/feedback-loop.js`) stores one thumb once in a shared store. ThumbGate cannot check that Kiro loads the project copy. A file in the repository therefore decides whether the global hooks act in that folder. The error paths do not check it, so bad input can be denied by both copies. `init --agent=kiro --global` writes the global file instead of a project one, and leaves an existing project copy in place. In the home folder the project path is the global file, so a plain `init` there leaves a `--global` file as it is.

**Protecting the stores.** `selfProtectReason` (the Kiro gate's check that stops the agent editing ThumbGate's hooks) also denies file writes and edits under `~/.thumbgate/kiro`, and shell commands that name `.thumbgate/kiro` or the whole `~/.thumbgate` and also change files: a mutation command (bare or called by its path), a redirect into the store, or a redirect after `cd` or `pushd`. It is a text match and not a sandbox: a change made indirectly, through a script, a variable or another program, is not detected.

**After a thumbs-down.** The hook asks the agent to ask "What should I do instead?". In a Kiro store it does not ask the agent to save the answer, because no MCP server or CLI capture points at that store and the answer would land somewhere else.

**`thumbgate holds`.** `holdsCommand` in `bin/cli.js` asks `kiroHoldStores(cwd, { recovery })` which stores to cover. When the folder has a Kiro store, it returns that store, plus the folder's own store if there is one. With `recovery` (`list`, `release`, `wait`) and no own store, it also returns the older per-name store under `~/.thumbgate/projects` where one exists, because other agents keep this folder's holds there. It never follows the last active project. `off` and `on` do not include the per-name store, which same-named folders share, and `list` reports holds as off from the Kiro and own stores only. When the folder has no Kiro store, the function returns nothing and the command reads the usual store, as before.

**Undo.** Delete `~/.kiro/hooks/thumbgate.json`. Kiro stores stay on disk, and a project copy keeps using its folder's Kiro store. Removing a store directory loses its holds and lessons. `thumbgate uninstall` is not the undo for this: it removes ThumbGate from other agents too.

**Working with PR 6909.** Both PRs change `runKiroGate`. When 6861 takes in 6909, the engine's verdict must pass through 6909's `applyBaseline(verdict, input, {env: process.env, host: 'kiro'})` (`scripts/security-baseline.js`), after the store is chosen. For the rest of the Kiro gate file, this PR's side is kept.

## Alternatives

*   *One shared store for all folders.* Rejected: approvals release other projects' holds and lessons cross projects.
*   *One store per repository root.* Rejected: a run at the root or in a sibling could silently replace a subfolder's own store and its holds.
*   *Always create `.thumbgate/` per repo.* Rejected: writes into repos the person did not choose.
*   *Delete the project copy to avoid double runs.* Rejected: the IDE reads only the project copy.
*   *The project copy ignores Kiro stores.* Rejected: adding a project copy would silently abandon that folder's holds and lessons.
*   *The project copy always uses a Kiro store.* Rejected: it moves data for people who never asked for global hooks.

## Risks and mitigations

*   *A subfolder is a separate project.* A thumb given in `repo/pkg` is not seen when Kiro opens `repo`, and a repo root's `.thumbgate/` is not used from a subfolder. This matches the project copy, which also works on the opened folder. In the README.
*   *The project copy is present but Kiro does not run it*, or `thumbgate` is not on PATH: in a session that starts with the file there, that folder has no gate. Accepted; the live run checks that Kiro runs it. A file added during a session no longer has this effect.
*   *Both hooks run* when a copy appears mid-session and Kiro does load it at once, or when a session is resumed. Warnings show twice, and a one-time approval can be used up by one of the two checks, so the call is refused and the person approves again. This errs toward refusing.
*   *Session records* are small files that accumulate under `~/.thumbgate/kiro/sessions`.
*   *The older per-name store is shared by same-named folders*, so `holds release` in one releases holds kept there for the other, as it does today without Kiro.
*   *Only `thumbgate holds` covers Kiro stores.* The dashboard, `thumbgate unblock holds`, `doctor` and `compass` read the usual store, and a hold message that mentions the dashboard does not apply to a Kiro store. Approving in Kiro and `thumbgate holds release` work.
*   *A folder with a project copy and no Kiro store* behaves as before this PR, including writing `.thumbgate/` and the usual store's folder-name fallback.
*   *`thumbgate holds` in a folder with no Kiro store* reads the usual store, so its fallbacks still apply, and `off` or `on` in a folder with no store at all writes `<folder>/.thumbgate`, as before.
*   *Split data.* `init --agent=kiro` points the MCP server at the folder, not at its Kiro store. What MCP, the CLI or another agent writes there is not read by Kiro hooks that use a Kiro store, and the reverse. There is no merge.
*   *The answer to "What should I do instead?" is not saved* in a Kiro store. The thumb and its hold are.
*   *Moved or renamed folder*: it starts an empty store; the old one stays, unused. In the README.
*   *Same user can read and, from outside Kiro's tools, change every store.* Indirect changes from inside Kiro are not detected either, and were not tested.
*   *Two windows on one folder* append to the same JSONL files; the send-gate state and summary files are read-modify-write and not atomic, as in per-project use today.
*   *`kiro-sync-steering` (which writes lessons into Kiro's steering file) and lesson search*, run from the CLI in a storeless folder, do not look in the Kiro store.

## Files

*   `scripts/kiro-hook-gate.js` (protected by the design-review policy): `selectKiroStore`, `applySharedStore`, `useKiroStore`, `kiroHoldStores`, `projectHookCovers`, `stepsAside`, the store self-protect check, the global hook file contents and the `--global` option.
*   `bin/cli.js`: `kiro-gate` and `kiro-capture` pass `--global`; `writeKiroHooks` writes the global file; `holdsCommand` covers the stores `kiroHoldStores` returns.
*   `tests/kiro-hooks.test.js`
*   `adapters/kiro/README.md`
*   `.changeset/kiro-global-hooks.md`

## Detailed Implementation Plan

1.  Code as in Plan. The gate uses the payload's `cwd` (or the process working folder when the payload cannot be parsed); capture uses the process working folder. Kiro is assumed, not verified, to run both hooks in the opened folder.
2.  Tests: global commands end in `--global`; a storeless folder stays empty, also after bad input, and its store is mode 0700; another tool's project variable does not redirect; an own store is used; same-named folders, the home folder and a later `.thumbgate/` do not change or share stores; two folders keep separate holds and `holds list` and `release` find them; a project copy added later keeps those holds, and `holds` never reaches another project; a subfolder gets its own store, a symlink the same one, a renamed folder a new one; a subfolder's own store and holds survive a run at its parent; the global hooks step aside only for an enabled, correctly triggered project copy in the opened folder; a copy added during a session leaves the global gate running, a session that starts with it steps aside, and a call with no session id is checked; `holds list` and `release` reach a hold in the per-name store after a Kiro store exists; store writes are denied and reads allowed; four captures at once over two folders lose no line.
3.  Test evidence: `kiro-hooks`, `kiro-init`, `kiro-false-positives`, `kiro-thumbs-loop`, `cli` and `package-boundary`, 159 pass, 0 fail (24 Dec 2026 ET, local). The two newest tests fail without their fixes. Not covered by a test: the data scope and volume branches.
4.  The PR stays a draft until PR 6909 is merged and a live run in Kiro CLI V3, on a build of this PR with `--global`, passes all of these:
    *   In a throwaway folder with no project copy, a typed thumbs up is stored in the Kiro store and the folder gains no file.
    *   After a typed thumbs down, the next call on that action is warned, which shows that gate and capture use the same folder.
    *   With a project copy added, one thumb is stored once.
    *   After `init --agent=kiro` runs inside a session, a force push is still refused. If it is not, stepping aside must change before the PR leaves draft.
    *   The agent is refused when it tries to switch holds off.

## Accepted trade-offs

*   `compass` does not show counts kept in Kiro stores; run it with `THUMBGATE_FEEDBACK_DIR` set to one. Store names are hashes, so finding the right one means looking at its log.
*   With an explicit `THUMBGATE_FEEDBACK_DIR` and `--global` in a storeless folder, the thumbs-down message also leaves out "save the answer".
*   The risks above are not fixed here.
*   A few plain reads of a store, such as `find` on it, are refused.
*   An explicit `THUMBGATE_FEEDBACK_DIR` is not tested through the hooks.
*   Mode 0700 is best effort: if the folder cannot be created or changed, the hook carries on.
*   The write and edit check covers the Kiro tool names the gate recognizes; a file tool under another name is not checked.
*   "No file appears in a repo" covers hook runs only; `init` writes `.kiro/settings/mcp.json`, the steering file and `.thumbgate/` in the folder it runs in.

<!-- design-review
verdict: GO
doc_sha256: c603d00eda39dd88981f6aa551ea077c8d3b748cf91dc372246f6eb4446aaaff
author_run: session_01XTbxEaSJge7JiiZNMoTyWE
stamped_at: 2026-12-24T01:53:11Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-23-kiro-hook-hardening/comprehension.md
report_sha256 comprehension: afa2d299980425acc23d5ee9cc98faf6e88cb0ce40262936f9628b3f85a2c7e0
review adversarial: docs/designs/reviews/2026-12-23-kiro-hook-hardening/adversarial.md
report_sha256 adversarial: fbcef0c1739fddb5b5752c7ebc487fb15177de987f24e46be942ec20d8388b6f
review readiness: docs/designs/reviews/2026-12-23-kiro-hook-hardening/readiness.md
report_sha256 readiness: 1e8361010b5f2a9c236c2b875e56a48e668c5a83dcc3cad9fe616bb668b74f5d
-->
