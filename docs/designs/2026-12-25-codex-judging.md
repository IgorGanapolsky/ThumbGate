# Judge Codex tool calls correctly

*   **Author:** Claude
*   **Status:** Implemented on PR 6868; this review is retrospective.
*   **Date:** 2026-12-25

## Overview

ThumbGate checks each tool call an AI coding agent is about to run. The agent's host calls ThumbGate's *hook* before the call, and ThumbGate's *gates* (rules) allow it, ask the person, or refuse it. OpenAI's Codex reads hooks from `hooks.json` or `config.toml` in its home folder (`$CODEX_HOME`, else `~/.codex`) ([Codex hooks](https://learn.chatgpt.com/docs/hooks)).

This design is about what happens once a Codex call reaches the gate check. Changing how `thumbgate init` writes and removes Codex hooks is a second, later change and is not part of this one.

## Problem

1.  Codex reports every file edit as the tool `apply_patch`, with the patch text in `tool_input.command`. The gates did not know that tool, so no path or content rule judged a Codex file edit.
2.  Codex supports refusing a call and adding context. It parses `permissionDecision: "ask"`, `decision: "approve"`, `continue` and `stopReason` but does not support them: it marks the hook run as failed and runs the call. So an "ask" from ThumbGate let the call through.
3.  Self-protection knew only the `.codex` folder name, so an agent could rewrite the hook files of a custom `CODEX_HOME`, or `hooks.json` anywhere.
4.  A Codex hook command started the npm package, which is frozen at an old release that has none of this.

## Goals and non-goals

*   **Goal:** Codex shell commands and file edits are judged, answered in a form Codex acts on, and ordinary writes to the Codex hook files are refused.
*   **Non-goal:** a sandbox. The gates read a tool call before it runs. A program the agent writes and then runs can do what the gates would have refused.
*   **Non-goal:** writing, repairing or removing Codex hooks (second change).

## Plan

1.  **Reading a patch** (`applyPatchInput`, `scripts/harness-tool-names.js`). An `apply_patch` call becomes an `Edit` call that carries every file the patch adds, updates, deletes or moves to (absolute, from the hook's `cwd`) and the lines it adds, per file and together. A header line may start with spaces, as Codex allows.
2.  **One file at a time** (`judgeEachFile`, `scripts/gate-check-core.js`). The gate check turns a patch into one `Edit` call per distinct file, with that file's added lines, and judges each as in an agent that edits one file per call. It stops at the first refusal; otherwise the strictest answer stands (refuse, then ask, then warn, with distinct warnings joined). The operator-bypass floor and the time-budget floor use the same split. A patch that names no file is judged as the original call.
3.  **Direct engine callers** (`scripts/gates-engine.js`). Code that calls the engine without the gate check gets the single combined `Edit` call; path rules see every file of it.
4.  **Security baseline** (`scripts/security-baseline.js`). A patch is judged as one edit per file with that file's added lines. A patch whose files cannot be read is flagged "ask".
5.  **Self-protection** (`scripts/gates-engine.js`). The `self-protect-hooks-disable` gate refuses these writes to the Codex `hooks.json` and `config.toml`; reading is allowed.

| How the agent writes | Target | Refused |
| --- | --- | --- |
| edit tool or patch | the two files in the gate process's `CODEX_HOME` (or `~/.codex`), by any path that resolves to them, including through symlinks | yes |
| edit tool, patch or shell | any folder named `.codex` | yes |
| shell redirect, `rm`, `mv`, `cp`, `tee`, `sed -i` and similar | `$CODEX_HOME/…` or the absolute path | yes |
| shell commands above | `~/…` or `$HOME/…`, for a custom home under `HOME` | yes |
| `apply_patch <<…` in the shell | as for a patch | yes |
| shell, any other way (see Accepted trade-offs) | | no |

6.  **What Codex is told** (`forCodex`, `scripts/gate-check-core.js`). Codex is recognised by `turn_id` in the `PreToolUse` input. There the answer is rebuilt from a refusal with its reason or added context, plus `systemMessage` (supported; it carries the line for the person). Every "ask" becomes a refusal that says Codex cannot ask and points to the person's terminal. It runs before the person's one-time override, so an override still applies, and again after it, because an override can leave another rule's "ask" behind. Other hosts are unchanged.
7.  **Hook command** (`scripts/hook-runtime.js`). Codex hook commands call `~/.thumbgate/bin/thumbgate-hook`, which runs the installed release, instead of the frozen npm package.

## Delivery

This is the first of two pull requests. The second (hook writing, repair, removal and guide) must merge after it and before the next release: a hook that reaches Codex before the answers are fixed would let an "ask" run. Between the two, one gap exists on `main` only: `init` run from a developer's source checkout writes a command naming a launcher it does not install. The second change installs it.

## Alternatives

*   **Teach each gate to parse patches.** Every future gate would have to remember to. One conversion at the input covers them all.
*   **Judge the whole patch as one edit.** Checks that read the first file, or take its type for every file, would miss the others (seen in review: a script file later in a patch went unscanned).
*   **Let an "ask" through with a warning in Codex.** Codex would run what another agent makes the person confirm. A refusal the person can override or run themselves keeps the same protection, at the price of more refusals.
*   **Protect every file named `hooks.json`.** Many projects have one, so ordinary edits would be refused.

## Files

`scripts/harness-tool-names.js`, `scripts/gates-engine.js`, `scripts/gate-check-core.js`, `scripts/security-baseline.js`, `scripts/hook-runtime.js`, `tests/codex-judging.test.js`, `tests/cli.test.js`, `tests/statusline.test.js`, `package.json`, `.changeset/codex-hooks-json.md`.

## Detailed Implementation Plan

1.  `scripts/harness-tool-names.js`: `applyPatchInput`; `canonicalizeToolCall` turns `apply_patch` into `Edit`.
2.  `scripts/gates-engine.js`: pass the hook's `cwd` to that conversion; build the two self-protect patterns from the Codex home names, ending at the file name; `editsCustomCodexHooks` for edit tools; shell-run patches; every file of a patch is matched on its own.
3.  `scripts/security-baseline.js`: judge a patch per file.
4.  `scripts/gate-check-core.js`: `patchedEdits`, `judgeEachFile`, `forCodex` first and last.
5.  `scripts/hook-runtime.js`: Codex hook commands call the launcher.
6.  Tests in `tests/codex-judging.test.js`, written to fail on the earlier code.

Rollback: revert the merge commit. Nothing on a person's machine is written by this change.

## Accepted trade-offs

*   **Other shell forms still reach the hook files:** `cd` into the home then `rm hooks.json`, copying into the folder by directory name, moving or renaming the folder, `ln`, `curl -o`, `find -delete`, or a relative path to a custom home inside the project. The same matcher guards Claude Code's settings with the same gaps. Edit tools and patches, the usual way an agent changes a file, are covered. Closing it means resolving shell targets against the tracked `cd`, for every agent at once.
*   **A script in a shell heredoc** (`python3 - <<'PY'` writing the hook file) is not refused; the `-c` and `-e` forms are. Same matcher, same reason.
*   **A large patch takes longer,** one engine run per file, inside the hook's time budget (4 seconds by default). Past the budget the time-budget floor answers: it refuses what it can tell is unsafe and allows the rest.
*   **An indented context line that looks like a header** is read as a header. The cost is an extra file judged, never one skipped.
*   **Windows without WSL** cannot run the launcher; the installer already directs those users to WSL.
*   **Not every Codex tool path is known to call `PreToolUse`,** and the Codex page does not say what happens when the hook command is missing, crashes or times out. Assume the call runs.
*   **More refusals in Codex** than in agents that can ask.
