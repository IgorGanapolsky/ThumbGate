# Concepts brief: a Claude plugin that desktop users can install without a terminal

Written by the Elephant (author session) on 2026-12-11. No code in this phase. Questions the Elephant would ask were answered from the repository and Anthropic's published docs; assumptions are marked.

## The idea

Igor wants a Claude desktop user to add ThumbGate by clicking through the app (Customize, Plugins, Add marketplace, GitHub repository) and have the pre-action hooks actually run. Today that route cannot work: Anthropic's plugin platform-support page (retrieved 2026-12-11) says executables in a top-level `bin/` directory "Can't be installed" on claude.ai chat and Cowork, and our plugin's root is the repository root (marketplace entry `source: "./"`), which has a top-level `bin/` (the npm CLI).

## Facts established

- The same page says hooks (`hooks/hooks.json`) and local MCP servers load in Cowork and Claude Code, and are ignored in chat. So a plugin without `bin/` can carry hooks to Cowork and Claude Code.
- Every hook in `hooks/hooks.json` runs `node ${CLAUDE_PLUGIN_ROOT}/bin/cli.js <subcommand>` or `node ${CLAUDE_PLUGIN_ROOT}/scripts/hook-pre-tool-use.js`, so hooks need the whole repository, which is why the root is the plugin.
- `scripts/install-shim.js` already generates `~/.thumbgate/bin/thumbgate-hook`: a shell script that execs the cached runtime, and on first use installs the SHA-256-checked GitHub release channel tarball (fixed host, lock, 60-minute failure pause, fallback to npm). One launcher already solves "get the runtime onto this machine safely".
- `plugins/claude-directory` is a precedent for a second, smaller plugin in this repo (hosted MCP server only, no hooks, so not protection).
- We cannot log in to Claude here, so we cannot click the Customize flow. We can install a plugin from a local clean HOME with `claude plugin install` and run its hooks.

## Assumptions (Elephant's answers)

- The `bin/` rule is about a directory literally named `bin/` at the plugin root. A plugin rooted in a subdirectory that has no `bin/` is installable. (Unproven until someone tries the Customize flow; the design must not claim it works there.)
- A marketplace may list two plugins with different `source` paths. Anthropic's marketplace schema supports a relative path source per plugin.
- Windows native shells are out of scope: the shim is POSIX shell, as it is today.

## Candidate shape

A second plugin, `thumbgate-light`, rooted at `plugins/claude-light/`, with no `bin/`. Its hooks run a copy of the shim script, kept identical to what `install-shim.js` emits by a generator and a drift test. The shim fetches and caches the verified runtime on first use, then execs it. No new download code and no duplicated gate logic.

## What would make this wrong

- Hook timeouts: first-run install can take longer than a hook allows. Mitigation needed (the shim already waits up to 45 s on a lock; hook `timeout` must cover it, or first call must fail open with a visible notice).
- Honesty: until runtime is cached, hooks fail open. The plugin must say so, and the site must not promise protection before the first successful hook run.
- Two plugins named `thumbgate` collide; the light one needs its own name and the docs must say which to pick.
- The advisory lesson-injection hook (`scripts/hook-pre-tool-use.js`) is not reachable through the shim; the light plugin would not have it.

## Success test

On a clean HOME: `claude plugin install thumbgate-light@thumbgate-marketplace` installs; a force-push tool call is denied by the hook (after the runtime caches); the install has no `bin/` at the plugin root. Desktop Customize acceptance stays "untested" until someone with the app proves it.
