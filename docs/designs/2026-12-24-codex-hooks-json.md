# Codex hooks in hooks.json, protected from the agent they check

*   **Author:** Claude
*   **Status:** Implemented on PR 6868; this review is retrospective.
*   **Date:** 2026-12-24
*   **Brief:** [concepts_brief.md](reviews/2026-12-24-codex-hooks-json/concepts_brief.md)

## Overview

ThumbGate checks each tool call an AI coding agent is about to run. It can only do that if the agent's host runs ThumbGate's *hook*, a command the host calls before a tool call. The hook runs ThumbGate's *gates*: rules that allow or refuse the call. OpenAI's Codex reads hooks from `hooks.json` (or `[[hooks.PreToolUse]]` tables in `config.toml`) in its home folder: `$CODEX_HOME`, or `~/.codex` when that is not set ([Codex hooks](https://learn.chatgpt.com/docs/hooks)). Codex reports every file edit as the tool `apply_patch`, with the patch text in `tool_input.command`.

## Problem

`thumbgate init --agent codex` wrote the hooks into `config.json`, which Codex does not read for hooks, so a Codex user got the ThumbGate MCP server and no check on any action. A custom `CODEX_HOME` was ignored. The gates did not know `apply_patch`, so even a wired hook would not have judged a file edit. And once the hooks live in `hooks.json`, that file is a safety control that the checked agent can write to.

## Goals and non-goals

*   **Goal:** Codex shell commands and file edits are judged; an agent's ordinary writes cannot switch the check off; other tools' settings survive setup and removal.
*   **Non-goal:** a sandbox. The gates read a tool call before it runs. A program the agent writes and then runs can do what the gates would have refused.
*   **Non-goal:** trusting the hooks for the person.

## Plan

1. **Wiring** (`wireCodexHooks`). Write `hooks.json` in the Codex home through a temp file and a rename. Refuse an unreadable file, a `hooks` field that is not an object, or an event that is not a list, and leave `hooks.json` as it was; `init` then exits non-zero and says no hooks were added (the MCP server entry in `config.toml` is written first and stays). A `config.json` that does not parse is not rewritten.
2. **Whose command is it.** A command is ThumbGate's to replace or remove only when at least one part of it runs ThumbGate and every other part is `[`, `test`, `mkdir`, `true`, `false`, `exit`, `:` or `cd`. So `my-audit && thumbgate gate-check` stays. A current command with only environment settings in front of it (`THUMBGATE_STRICT_ENFORCEMENT=1 …`) is left as written. ThumbGate's old entries in `config.json`, which Codex never read, are taken out by the same test.
3. **Launcher.** Hooks call `~/.thumbgate/bin/thumbgate-hook`, which runs the installed release. Wiring installs it, restores its execute bit, and replaces the do-nothing script that removal leaves there (so agent sessions still open do not fail). With `THUMBGATE_CODEX_USE_SOURCE_RUNTIME=1` on a source checkout, the hooks run that checkout and no launcher is installed.
4. **File edits** (`applyPatchInput`, `scripts/harness-tool-names.js`). An `apply_patch` call becomes an `Edit` call that carries every file the patch adds, updates, deletes or moves to (absolute, from the hook's `cwd`) and the lines it adds. A header line may start with spaces, as Codex allows. Path rules, self-protection included, judge each file on its own; content rules see the added lines. The security baseline (`scripts/security-baseline.js`) judges a patch as one edit per file with that file's added lines, so its secret, persistence and agent-configuration rules apply. A patch whose files cannot be read is flagged.
5. **Self-protection** (`scripts/gates-engine.js`). The `self-protect-hooks-disable` gate refuses these writes to `hooks.json` and `config.toml`; reading is allowed.

| How the agent writes | Target | Refused |
| --- | --- | --- |
| edit tool or patch | the two files in the gate process's `CODEX_HOME` (or `~/.codex`), by any path that resolves to them, including through symlinks | yes |
| edit tool, patch or shell | any folder named `.codex` | yes |
| shell redirect, `rm`, `mv`, `cp`, `tee`, `sed -i` and similar | `$CODEX_HOME/…` or the absolute path | yes |
| shell commands above | `~/…` or `$HOME/…`, for a custom home under `HOME` | yes |
| `apply_patch <<…` in the shell | as for a patch | yes |
| shell, any other way (see Limits) | | no |

6. **Removal** (`scripts/uninstall.js`). Take out of `hooks.json` only ThumbGate's commands (rule 2), remove from `config.toml` ThumbGate's MCP server and the hook tables whose `command` or `args` run ThumbGate (comments count for nothing, so a table that only mentions the name stays) and, from `config.json`, its commands by rule 2, replace the launcher with the do-nothing script, and report a file that could not be written.
7. **Repair at MCP server start** (`scripts/codex-self-heal.js`). When the ThumbGate MCP server starts and the Codex home already holds ThumbGate (its MCP server table, or one of its hooks), run the same wiring without downloading anything. A home where ThumbGate was never set up, or was removed, is left alone. `THUMBGATE_DISABLE_CODEX_SELF_HEAL=1` turns it off. When it changes hooks it says so on stderr.
8. **Trust.** Codex skips a new or changed hook until the person reviews it in `/hooks`. Until then no Codex call is checked. `init`, the repair notice and the [guide](../../plugins/codex-profile/INSTALL.md) say so.
9. **What Codex is told** (`forCodex`, `scripts/gate-check-core.js`). Codex parses `permissionDecision: "ask"`, `decision: "approve"`, `continue` and `stopReason` but does not support them: it marks the hook run as failed and runs the call ([Codex hooks](https://learn.chatgpt.com/docs/hooks)). Codex is recognised by `turn_id` in the `PreToolUse` input. There the answer is rebuilt from a refusal with its reason or added context, plus `systemMessage` (supported; it carries the line for the person). Every "ask" (security baseline or strict mode) becomes a refusal that says so and points to the person's terminal. It runs before the person's one-time override, so an override still applies, and again after it, because an override can leave another rule's "ask" behind. Other hosts are unchanged.

A hook that exits 2 or answers deny blocks the call. The Codex page does not say what happens when a `PreToolUse` command is missing, crashes or times out; assume the call runs.

## Delivery

The change is over the repository's 1,000-line limit, so it lands as two pull requests from one review.

1.  **Judging** (first): `scripts/gates-engine.js`, `scripts/harness-tool-names.js`, `scripts/security-baseline.js`, `scripts/gate-check-core.js`. A Codex call that reaches the gates is read and answered correctly. It wires nothing.
2.  **Wiring and removal** (after the first has merged): the hook files, the startup repair, uninstall, the guide. It must not ship first: a hook that reaches Codex before the answers are fixed would let an "ask" run.

## Alternatives

*   **`[[hooks.*]]` tables in `config.toml` only.** Codex reads them, but editing TOML without a parser risks another tool's tables. JSON can be read and rewritten whole.
*   **Keep `config.json`.** Codex never runs those hooks.
*   **Protect every file named `hooks.json`.** Many projects have one, so ordinary edits would be refused.
*   **Protect only `.codex`.** A custom `CODEX_HOME` would leave the check open to the agent.
*   **Teach each gate to parse patches.** Every future gate would have to remember to. One conversion at the input covers them all.
*   **Let an "ask" through with a warning in Codex,** all of them or the medium ones. Codex would run what another agent makes the person confirm. A refusal the person can override or run themselves keeps the same protection, at the price of more refusals.

## Detailed Implementation Plan

1. `scripts/harness-tool-names.js`: `applyPatchInput`, and `canonicalizeToolCall` turns `apply_patch` into `Edit`.
2. `scripts/gates-engine.js`: pass the hook's `cwd` to that conversion; build the two self-protect patterns from the Codex home names (`.codex`, `$CODEX_HOME`, the absolute path, `~/…`), ending at the file name; `editsCustomCodexHooks` for edit tools; shell-run patches; every file of a patch is judged on its own.
   `scripts/security-baseline.js`: a patch is judged per file. `scripts/gate-check-core.js`: `forCodex`, first and last.
3. `scripts/auto-wire-hooks.js`: wiring, ownership, launcher.
4. `scripts/install-shim.js`: execute bit. `scripts/hook-runtime.js`: Codex hook commands. `bin/cli.js`: a failed setup is reported as failed.
5. `scripts/uninstall.js`, `scripts/codex-self-heal.js`.
6. `plugins/codex-profile/INSTALL.md` and `adapters/codex/config.toml`: installer route, `/hooks`, removal.
7. Tests in `tests/codex-home-findings.test.js`, written to fail on the earlier code.

Rollback: before reverting, a person who already ran this release's `init` keeps the hooks and launcher; they can remove ThumbGate with its removal command from that release, then install the earlier one. Reverting the merge alone does not edit anyone's files.

## Accepted trade-offs

Each is a limit of this change, with why it is accepted and what would close it.

*   **Other shell forms still reach the hook files:** `cd` into the home then `rm hooks.json`, copying into the folder by directory name, moving or renaming the folder, `ln`, `curl -o`, `find -delete`, or a relative path to a custom home inside the project. The same matcher guards Claude Code's settings with the same gaps. Edit tools and patches, the usual way an agent changes a file, are covered. Closing it: resolve shell targets against the tracked `cd` and treat the home folder itself as protected, for every agent at once.
*   **A script in a shell heredoc** (`python3 - <<'PY'` or `node` writing the hook file) is not refused; the `-c` and `-e` forms are. Codex edits files with patches, which are covered. The same matcher guards Claude Code. Closing it: judge an interpreter's heredoc as a whole.
*   **The launcher is not protected from shell writes** by self-protection. Edit tools and patches are refused by the baseline's agent-configuration rule. It is shared by every agent ThumbGate wires and predates this change. Closing it: add `~/.thumbgate/bin` to the self-protect paths.
*   **`config.toml` hook tables.** `init` still writes `[hooks.pre_tool_use]` and `[hooks.user_prompt_submit]`, as it did before this change, and edits them by pattern. Those are not Codex event names. A separate change that removes the npm fallback from these lines owns their removal.
*   **Codex's own switch.** `[features] hooks = false` turns every hook off. Writing `config.toml` by a protected form is refused; a command that changes it without naming the file (possibly `codex features disable hooks`, not verified) is not. It belongs in the `self-protect-kill` rule, a separate policy change.
*   **Shell-run patches** are read without following an earlier `cd`, and only in the `apply_patch <<` form, not inside `bash -lc "…"`. A heredoc that quotes a patch of a protected file at the start of a line is refused too.
*   **Codex is recognised by `turn_id`.** A later Codex that drops it would get "ask" again. Another host that sends it gets the stricter answer.
*   **Codex refuses more than other agents, in default mode too,** since there is no prompt: an unknown `npx` package, a `git restore` or `git checkout` that discards changes, `git commit --no-verify`, `rm -rf` on an unresolved variable, uploading a local file to an unknown host. The person's one-time override works for many of these, not for exfiltration, secrets, guard tampering or catastrophic rules; those the person runs in their own terminal. The guide says so.
*   **The repair may not see a custom home.** If Codex starts MCP servers without `CODEX_HOME` (not verified), only the default home is repaired; `init` handles the custom one. The repair's trust notice goes to stderr and may not be shown (not verified).
*   **The gate sees `CODEX_HOME` as its own process has it.** A host that strips it from hooks leaves the `.codex` and `$CODEX_HOME` forms protected.
*   **Two writers at once:** the last one wins. There is no lock.
*   **The repair re-adds hooks a person deleted by hand** while the MCP server stays registered. The removal command also removes that registration.
*   **A project's own `.codex/hooks.json` or `config.toml` is refused too**, as before for `config.toml`. The person edits it themselves.
*   **Another tool's `statusLine` in `config.json` is replaced**, as before this change.
*   **Not tested:** the interactive `/hooks` approval, and a first install on a machine with no cached runtime. An earlier build of this branch was run with `codex-cli 0.180.0-alpha.5.1`, a throwaway `CODEX_HOME` and Codex's option that skips hook review: a force push was refused. Patch handling and the Codex answer came after that run and are tested against the documented hook input, not a live Codex.

## Files

*   `scripts/gates-engine.js`
*   `scripts/harness-tool-names.js`
*   `scripts/security-baseline.js`
*   `scripts/gate-check-core.js`
*   `scripts/auto-wire-hooks.js`
*   `scripts/uninstall.js`
*   `scripts/codex-self-heal.js`
*   `scripts/hook-runtime.js`
*   `scripts/install-shim.js`
*   `bin/cli.js`
*   `plugins/codex-profile/INSTALL.md`
*   `adapters/codex/config.toml`
*   `tests/codex-home-findings.test.js`
