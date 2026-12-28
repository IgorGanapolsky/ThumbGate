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

1.  **Reading a patch** (`applyPatchInput`, `scripts/harness-tool-names.js`). An `apply_patch` call becomes an `Edit` call that carries every file the patch adds, updates, deletes or moves to (absolute, from the hook's `cwd`) and the lines it adds, per file and together. A header line may start with spaces, as Codex allows; because such a line could also be plain context, the lines after it count for the file before it as well.

    **Content rules.** Rules that match content used to see the whole patch because it was the call's `command`. The converted call carries it as `patch_text` (per file: that file's part of the patch), which the engine's pattern rules match (the secret scanner is the exception; see Accepted trade-offs). A rule restricted to `apply_patch` by tool name still applies.
2.  **One file at a time** (`judgeEachFile`, `scripts/gate-check-core.js`). The gate check turns a patch into one `Edit` call per distinct file, with that file's added lines, and judges each as in an agent that edits one file per call. It stops at the first refusal; otherwise the strictest answer stands (refuse, then ask, then warn, with distinct warnings joined). The operator-bypass floor and the time-budget floor use the same split. A delete carries no added lines, so path rules judge it; a move names both the old and the new path.

    **Overrides.** A person can allow one call, or switch a rule off, on the override page. Either would release the whole patch while naming only the first refusing rule, so a refusal of a patch with several files is never released there; the reason says to send one file per patch. Self-protection refusals are never released for any call.

    A patch whose file headers cannot be read stays an `apply_patch` call: rules that match the raw patch text still apply, and the security baseline asks (step 4), which Codex gets as a refusal.
3.  **Direct engine callers** (`scripts/gates-engine.js`). Code that calls the engine without the gate check gets one combined `Edit` call: path rules see every file, but a content rule that takes a file type from the path uses the first. Codex hooks do not call the engine that way; they run the gate check.
4.  **Security baseline** (`scripts/security-baseline.js`). A patch is judged as one edit per file with that file's added lines. A patch whose files cannot be read is flagged "ask".
5.  **Self-protection** (`scripts/gates-engine.js`). The `self-protect-hooks-disable` gate refuses these writes to the Codex `hooks.json` and `config.toml`; reading is allowed.

| How the agent writes | Target | Refused |
| --- | --- | --- |
| edit tool or patch | the two files in the gate process's `CODEX_HOME` (or `~/.codex`), by any path that resolves to them, including through symlinks | yes |
| edit tool, patch or shell | any folder named `.codex` | yes |
| shell redirect, `rm`, `mv`, `cp`, `tee`, `sed -i` and similar | `$CODEX_HOME/…` or the absolute path | yes |
| shell commands above | `~/…` or `$HOME/…`, for a custom home under `HOME` | yes |
| `apply_patch <<…` (or `applypatch`) in the shell, also right after `cd <folder> &&` | as for a patch | yes |
| shell commands above | `${CODEX_HOME:-…}/…` | yes |
| shell, any other way (see Accepted trade-offs) | | no |

6.  **What Codex is told** (`forCodex`, `scripts/gate-check-core.js`). Codex is recognised by `turn_id` in the `PreToolUse` input, which the hooks page lists there as a Codex-specific extension. A host that also sent it would get this form, which never allows more. This has not yet been run against a live Codex; the release test does that. There the answer is rebuilt from a refusal with its reason or added context, plus `systemMessage` (supported; it carries the line for the person). Every "ask" becomes a refusal that says Codex cannot ask and points to the person's terminal. It applies to the time-budget answer too. It runs before the person's override, so an override of a single-file call still applies, and again after it, because an override can leave another rule's "ask" behind. Other hosts are unchanged.
7.  **Hook command** (`scripts/hook-runtime.js`). Codex hook commands call `~/.thumbgate/bin/thumbgate-hook`, which runs the installed release, instead of the frozen npm package.

## Delivery

This is the first of two pull requests. The second (hook writing, repair, removal and guide) must merge after it and before the next release: a hook that reaches Codex before the answers are fixed would let an "ask" run. Between the two, one gap exists: `init` and the repair at MCP server start write Codex commands naming the launcher without installing it. Where the launcher is absent, Codex's thumbs auto-capture and status line do not run. No gate is lost: the `PreToolUse` entry written today goes to `config.json`, which Codex does not read. This change does not bump the version, so it is not published on its own, and the second change installs the launcher.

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

Rollback: revert the merge commit. Merging writes nothing on anyone's machine; a developer who ran `init` in between runs it again.

## Accepted trade-offs

*   **Other shell forms still reach the hook files:** `cd` into the home then `rm hooks.json`, copying into the folder by directory name, moving or renaming the folder, `ln`, `curl -o`, `find -delete`, or a relative path to a custom home inside the project. The same matcher guards Claude Code's settings with the same gaps. Edit tools and patches, the usual way an agent changes a file, are covered. Closing it means resolving shell targets against the tracked `cd`, for every agent at once.
*   **A script in a shell heredoc** (`python3 - <<'PY'` writing the hook file) is not refused; the `-c` and `-e` forms are. Same matcher, same reason.
*   **A large patch takes longer,** one engine run per file. The 4-second time budget cannot interrupt that loop, so a very large patch runs past it and is still judged in full. Codex ends a hook after 600 seconds by default; assume the call then runs.
*   **A multi-file patch refused by a rule must be resent file by file** to use an override.
*   **An indented context line that looks like a header** is read as a header: an extra file is judged, and no file loses lines.
*   **A shell patch passed as an argument** (`apply_patch '…'`) rather than a heredoc is judged by the shell rules only, as before this change.
*   **Windows without WSL** cannot run the launcher; the installer already directs those users to WSL.
*   **Not every Codex tool path is known to call `PreToolUse`,** and the Codex page does not say what happens when the hook command is missing, crashes or times out. Assume the call runs.
*   **The secret scanner reads a patch's added lines only,** as it does for other agents' edits. Before, it read the whole patch, so a key on a removed or context line was refused; now it is not (rotating a key out of code works). A key written to a safe-storage folder is exempt, as for any edit. A direct engine caller whose first file is in safe storage skips the scan for the rest.
*   **A rule that names the `*** Begin Patch` line** no longer matches through the gate check, which judges file by file.
*   **A one-file patch with an indented header-like context line** counts as several files, so it cannot be overridden.
*   **More refusals in Codex** than in agents that can ask.

<!-- design-review
verdict: GO
doc_sha256: eac4e19b31e4d5ceb55814a2425702504f8637e4c08b820706f41955dff424df
author_run: session_01XTbxEWbZwVaVt2wFg13XSp
stamped_at: 2026-12-25T18:06:08Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-25-codex-judging/comprehension.md
report_sha256 comprehension: a54daa578133553f22473aa7da285a2e296357bbf30186c8e7bf63dbb7e8db8a
review adversarial: docs/designs/reviews/2026-12-25-codex-judging/adversarial.md
report_sha256 adversarial: 013ed829adfee8baf9eedd0f67d3a9d03bc5914c0776cd81971b924f48b0406e
review readiness: docs/designs/reviews/2026-12-25-codex-judging/readiness.md
report_sha256 readiness: cdf9db505a1dfb6013f2216b408f7c18f200ba5e4a0124910860d936c3c84b60
-->
