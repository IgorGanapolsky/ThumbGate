# A bin-less Claude plugin (`thumbgate-light`) so desktop users can install without a terminal

Status: draft for review. Author: the Elephant (install-section thread). Date: 2026-12-11.

## Problem

Igor's goal for the install section is "click, the app installs it": a Claude desktop user adds ThumbGate through Customize, Plugins, Add marketplace, GitHub repository, and the enforcement hooks run, with no terminal.

That route cannot work for our current plugin. Anthropic's plugin platform-support page (retrieved 2026-12-11) lists "Executables in a top-level `bin/` directory" as "Can't be installed" on claude.ai chat and Cowork, and "Loads" only in Claude Code. The same page says hooks (`hooks/hooks.json`) and local MCP servers load in Cowork and Claude Code. Our marketplace entry in `.claude-plugin/marketplace.json` has `"source": "./"`, so the plugin root is the repository root, and the repository root has `bin/` (the npm CLI, `bin/cli.js`). Every hook in `hooks/hooks.json` also launches `node ${CLAUDE_PLUGIN_ROOT}/bin/cli.js ...` or `node ${CLAUDE_PLUGIN_ROOT}/scripts/hook-pre-tool-use.js`, so the hooks depend on the whole repository being the plugin.

Consequence today: the site says the desktop route is "not tested yet" and shows no desktop steps, and an outside reviewer scores Claude desktop onboarding 35/100. We cannot prove the Customize route works until a plugin without `bin/` exists.

Non-goals: Windows native shells (the shim is POSIX shell, as it is today); changing the npm package layout; a hosted-MCP-only plugin (that already exists as `plugins/claude-directory` and does not enforce anything locally); claiming the Customize route works before a person with the desktop app has run it.

## Plan

Add a second, small plugin, `thumbgate-light`, rooted at `plugins/claude-light/`, with no `bin/` anywhere at its root. List it in `.claude-plugin/marketplace.json` next to the existing `thumbgate` entry, with `"source": "./plugins/claude-light"`.

Its hooks do not run repository code. They run one launcher, `plugins/claude-light/hooks/thumbgate-hook.sh`, with the same subcommands the full plugin uses. The launcher is the existing runtime shim from `scripts/install-shim.js` (`shimContent()`): it execs the cached runtime if present, and otherwise installs the SHA-256-verified GitHub release channel tarball from a fixed host (falling back to npm), under a lock, with a 60-minute pause after a failure. So the new plugin adds no download or gate logic of its own: first use fetches the real runtime, later uses exec it.

The shim today bakes the building user's home directory into its text (`RUNTIME_BIN="/home/<user>/..."`). A committed copy must be portable, so `shimContent` gets an optional `home` argument that defaults to `os.homedir()`. The generator passes the literal string `$HOME`; the shim already embeds each path with `JSON.stringify` inside bash double quotes, so `$HOME` expands at run time. Default behaviour (no argument) is unchanged, byte for byte.

Hook mapping (light plugin runs `sh "${CLAUDE_PLUGIN_ROOT}/hooks/thumbgate-hook.sh" <args>`):

| Event | Light plugin runs | Full plugin runs |
| --- | --- | --- |
| PreToolUse, all tools | `gate-check --defer-financial` | the same, plus `node scripts/hook-pre-tool-use.js` |
| UserPromptSubmit | `hook-auto-capture` | the same |
| PostToolUse and PostToolUseFailure (Bash, Teams sends) | `observe-tool-result` | the same |
| SessionStart | `session-start` | the same |
| Stop | `claim-stop-check` | the same |

The one deliberate difference: the light plugin does not run `scripts/hook-pre-tool-use.js`, the advisory lesson-injection hook (it adds matching lessons as context; it blocks only behind an opt-in flag). The enforcing path, `gate-check`, is the same code in both. The README and the site say so.

Honesty rules, enforced by tests where they can be:

1. Before the runtime is cached, the first hook call installs it (the shim waits up to 45 s on the install lock; hook `timeout` is set to 120 seconds so that wait fits). If the install fails, the shim already falls through to npm and, if that fails too, exits non-blocking; the plugin README tells the person to run `thumbgate doctor` after the first session, and the site does not promise protection before that succeeds.
2. The site and `llms.txt` only say the Customize route works after a person with the desktop app records it working. Until then the light plugin is listed as "terminal-installable, no `bin/`, desktop untested".
3. The plugin name is `thumbgate-light` and its description says "Pre-Action Checks, installs its runtime on first use". Two plugins with the same name would collide in `/plugin`, so it must not be called `thumbgate`.

## Alternatives

- Move or rename the repository-root `bin/`. Rejected: `package.json` `bin`, the npm package layout and the tarball channel all point at it, and a rename is a breaking change for every installed copy.
- Ship the whole runtime inside the light plugin (copy `scripts/`, `src/`, `config/` under a non-`bin` name). Rejected: roughly 15 MB and 900 files duplicated in git and regenerated every release, a second copy of gate logic to keep in step, and it freezes the plugin at one version while the shim keeps the runtime current.
- Write a new downloader inside the plugin. Rejected: it duplicates the shim's checked-download code, which is already reviewed and tested; a second copy is a second place for a supply-chain bug.
- Point hooks at `~/.thumbgate/bin/thumbgate-hook` and require `install.sh` first. Rejected: that puts the terminal back in front of the desktop user, which is the problem.
- Do nothing and keep "desktop not tested yet". Rejected: it leaves the lowest-scoring install route permanently unfixable.

## Files

Edited:

- `scripts/install-shim.js` (`shimContent()` takes an optional `home` argument; about 6 lines)
- `.claude-plugin/marketplace.json` (adds the `thumbgate-light` entry; the existing entry is untouched)

Added:

- `scripts/build-light-plugin.js` (writes `plugins/claude-light/hooks/thumbgate-hook.sh` from `shimContent('$HOME')`; `--check` mode exits 1 if the committed file differs)
- `plugins/claude-light/.claude-plugin/plugin.json`
- `plugins/claude-light/hooks/hooks.json`
- `plugins/claude-light/hooks/thumbgate-hook.sh` (generated, committed, marked DO NOT EDIT)
- `plugins/claude-light/README.md`
- `tests/claude-light-plugin.test.js`
- `.changeset/bin-less-claude-plugin.md`
- `docs/designs/2026-12-11-bin-less-claude-plugin.md` (this file) and its reviews under `docs/designs/reviews/2026-12-11-bin-less-claude-plugin/`

## Detailed Implementation Plan

1. `scripts/install-shim.js`: change `function shimContent()` to `function shimContent(home = os.homedir())` and build `RUNTIME_BIN`, runtime dir, stamp, fail and lock paths from `home` (they are derived from `os.homedir()` at module top today for `RUNTIME_BIN` only, and inline for the rest). `SHIM_PATH` and `installShim()` keep using the real home. No other behaviour changes; a test pins `shimContent()` output equal to its pre-change output on the same home.
2. `scripts/build-light-plugin.js`: `const text = shimContent('$HOME')`; assert the text contains no absolute path of the building user (no `os.homedir()` string); write it to `plugins/claude-light/hooks/thumbgate-hook.sh` with mode 0755; `--check` compares and exits 1 on drift. Add `npm run build:light-plugin` and run `--check` from the new test, so a shim change that is not regenerated fails CI.
3. `plugins/claude-light/hooks/hooks.json`: the five events above, each hook `{"type":"command","command":"sh","args":["${CLAUDE_PLUGIN_ROOT}/hooks/thumbgate-hook.sh", ...subcommand], "timeout": 120}`. The matchers match the full plugin's.
4. `plugins/claude-light/.claude-plugin/plugin.json`: name `thumbgate-light`, version equal to the package version (kept by `scripts/sync-version.js`; add the file to its list), description as in Plan item 3, no `bin`, no `commands`.
5. `.claude-plugin/marketplace.json`: append an entry `{ "name": "thumbgate-light", "source": "./plugins/claude-light", "description": ..., "version": ... }`.
6. `tests/claude-light-plugin.test.js`: (a) `plugins/claude-light` has no `bin` entry at its root; (b) `hooks.json` parses and every hook command is `sh` with the launcher path and a subcommand from the full plugin's list; (c) the committed launcher equals `shimContent('$HOME')` and contains no `/home/` or `/Users/` literal; (d) `shimContent()` with no argument is unchanged; (e) the marketplace lists both plugins with distinct names; (f) site and `llms.txt` do not contain the phrase "Add marketplace" as a working desktop route.
7. Clean-HOME proof, run by the author and pasted into the PR: with a fresh `HOME`, `claude plugin marketplace add <repo path>` then `claude plugin install thumbgate-light@thumbgate-marketplace`, then pipe a force-push PreToolUse payload to the installed hook command with `THUMBGATE_NO_TELEMETRY=1` and show `permissionDecision: deny`. The runtime fetch needs the network; the proof states which version it cached.
8. Coordination: the "Ship Duet's deny fix for database drops" thread owns shim behaviour changes. Message it before the PR with the `shimContent(home)` signature so the two edits do not collide; rebase on its merge if it lands first.

## Verification and what stays unproven

Provable here: no `bin/` at the light plugin root; the hook denies a force-push after install in a clean HOME; the launcher has no baked home path; the full plugin is unchanged. Not provable here: that the Claude desktop app's Customize, Add marketplace flow accepts `thumbgate-light` and runs its hooks. That is recorded as untested in the README and on the site until someone with the app runs it and reports the result.

## Accepted trade-offs

- The light plugin lacks the advisory lesson-injection hook. Accepted: it is advisory and off the enforcing path; the README says so.
- First use needs the network and can take up to the 45 s lock wait. Accepted: same as the existing shim; the 120 s hook timeout covers it.
- Two plugins in one marketplace is more to explain. Accepted: the site leads with one for each audience and names the difference in one line.
