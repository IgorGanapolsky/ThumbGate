# Codex hooks in hooks.json, protected from the agent they check

*   **Author:** Claude (Elephant)
*   **Status:** Implemented on PR 6868; this review is retrospective.
*   **Date:** 2026-12-24
*   **Brief:** [concepts_brief.md](reviews/2026-12-24-codex-hooks-json/concepts_brief.md)

## Overview

ThumbGate checks each tool call an AI coding agent is about to run. It can only do that if the agent's host runs ThumbGate's *hook*, a command the host calls before a tool call. OpenAI's Codex reads hooks from `hooks.json` (or `[hooks]` tables in `config.toml`) in its home folder: `$CODEX_HOME`, or `~/.codex` when that is not set.

## Problem

`thumbgate init --agent codex` wrote the hooks into `config.json`. Codex does not read hooks there, so a Codex user got the ThumbGate MCP server and no check on any action. A custom `CODEX_HOME` was also ignored. Once the hooks live in `hooks.json`, that file is a safety control, and the agent being checked can write to it.

## Plan

1. **Wiring** (`wireCodexHooks`, `scripts/auto-wire-hooks.js`). Write `hooks.json` next to `config.json` in the Codex home, through a temp file and a rename. Replace a command only when it runs ThumbGate, so another tool's command in the same group stays. Refuse an unreadable file, or a `hooks` field that is not an object, and change nothing. A failed setup makes `init` exit non-zero and say that no hooks were added.
2. **Launcher.** Hooks call `~/.thumbgate/bin/thumbgate-hook`, which runs the installed release. Wiring installs it, replaces the no-op that removal leaves behind, and restores its execute bit. A developer's source-runtime override skips it.
3. **Self-protection** (`scripts/gates-engine.js`, the only gate-logic file). The `self-protect-hooks-disable` gate refuses agent writes to `hooks.json` and `config.toml` in: a folder named `.codex`, a command that writes `$CODEX_HOME/...`, and the absolute path in the gate process's `CODEX_HOME`. A file edit tool reaching a custom home inside the project arrives as a repo-relative path, so `editsCustomCodexHooks` resolves it against the repository root and compares it with the home and its real path. Reading the files is allowed.
4. **Removal** (`scripts/uninstall.js`). Take out of `hooks.json` only commands that run ThumbGate, remove the MCP server tables from `config.toml`, keep everything else, and report a file that could not be written.
5. **Trust.** Codex skips hooks a person has not reviewed. `init` and the guide say to run `/hooks` once. ThumbGate does not trust its own hooks.

## Alternatives

*   **`[hooks]` tables in `config.toml` only.** Codex reads them, but editing TOML in place without a parser risks another tool's tables. JSON can be read and rewritten whole.
*   **Keep `config.json`.** Codex never runs those hooks.
*   **Protect every file named `hooks.json`.** Many projects have one, so ordinary edits would be refused.
*   **Protect only `.codex`.** A custom `CODEX_HOME` would leave the check open to the agent.

## Detailed Implementation Plan

1. `scripts/auto-wire-hooks.js`: `wireCodexHooks`, `wireCodexHooksJson`, ownership by `isThumbgateCommand`, `saveHookFile`.
2. `scripts/gates-engine.js`: build the two self-protect hook patterns from the Codex home names; add `editsCustomCodexHooks` for edit tools.
3. `scripts/uninstall.js`: Codex ownership, TOML table removal, write failures reported.
4. `scripts/codex-self-heal.js`: repair at MCP server start, without downloading the runtime.
5. Tests: `tests/codex-home-findings.test.js`, each written to fail on the earlier code.

Rollback: revert the merge commit. Hook files already written keep calling the launcher until ThumbGate is removed from them.

## Limits

*   A shell command that writes a custom Codex home **inside the project** by a relative path (`profile/hooks.json`) is not matched. Edit and write tools are.
*   The gate sees `CODEX_HOME` as its own process has it. An agent host that unsets it for hooks leaves only the `.codex` and `$CODEX_HOME` forms protected.
*   Two processes writing `hooks.json` at once: the last one wins. There is no lock.
*   The launcher is shared by every agent ThumbGate wires, and this change adds no new protection for it.
*   Not tested: the interactive `/hooks` approval, and a first install on a machine with no cached runtime. An earlier build of this branch was run with `codex-cli 0.180.0-alpha.5.1`, a throwaway `CODEX_HOME` and the hook-trust bypass: a force push was refused.

## Files

*   `scripts/gates-engine.js`
*   `scripts/auto-wire-hooks.js`
*   `scripts/uninstall.js`
*   `scripts/codex-self-heal.js`
*   `scripts/hook-runtime.js`
*   `scripts/install-shim.js`
*   `bin/cli.js`
*   `plugins/codex-profile/INSTALL.md`
*   `adapters/codex/config.toml`
*   `tests/codex-home-findings.test.js`
