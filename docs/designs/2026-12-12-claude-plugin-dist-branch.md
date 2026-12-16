# Plugin install from a plugin-only tree on a `claude-plugin-dist` branch

> **Implementation status:** Implemented. Evidence checked 2026-12-15: code on main cites it; all 4 repo paths it names exist.

Status: proposed, short form (no protected gate, release or billing path is edited, so no Goldfish stamp is required).

Terms. The marketplace is `.claude-plugin/marketplace.json`; the plugin is `thumbgate@thumbgate-marketplace`. `overrides` is the npm `package.json` field that pins transitive dependency versions; ours are security pins.

## Problem

`claude plugin install thumbgate@thumbgate-marketplace` installs from the repository root (`"source": "./"`). Claude Code only installs a plugin's npm packages when its `package.json` sets no `overrides`, the install runs from a lockfile of registry packages, and no install script runs. Our root `package.json` sets `overrides`, so every plugin install prints "The packages it lists were not installed, because its package.json sets overrides" and installs nothing (reproduced on Claude Code 2.1.346 with 1.101.1). The core hooks still work without packages (force-push is denied, feedback capture and `doctor` run), but a new user sees a warning and a plugin with no dependencies. Dropping `overrides` would reopen the security alerts they close and would change `install.sh` installs too. Installing from the root without `overrides` was measured at 222 packages and 901 MB, and `better-sqlite3` arrives without a binary because install scripts do not run.

## Plan

Publish a plugin-only tree and point the marketplace entry at it.
1. `scripts/build-claude-plugin-dist.js <outDir>` copies exactly the files `npm pack` would ship, and writes a `package.json` with the same name and version, only the pure-JavaScript dependencies (`@anthropic-ai/sdk`, `dotenv`, `js-yaml`, `stripe`) at the root package's own version specs, no `overrides`, no scripts, then generates `package-lock.json` with `npm install --package-lock-only --ignore-scripts`. Native or heavy packages (`better-sqlite3`, lancedb, apache-arrow, playwright-core, the protobuf packages) stay out: they would arrive without a binary or add hundreds of megabytes.
2. `.github/workflows/claude-plugin-dist.yml` runs on a push to `main` that changes `package.json`, the builder or the workflow, and on dispatch. It builds the tree, checks it (no `overrides`, lockfile present, `plugin.json` version equals `package.json` version, a force-push through the tree's `gate-check` is denied), and adds one commit to the `claude-plugin-dist` branch (an orphan branch created on first run; never force-pushed).
3. A second, small PR (after the branch exists and has been verified) changes the marketplace entry `source` to `{"source": "github", "repo": "IgorGanapolsky/ThumbGate", "ref": "claude-plugin-dist"}`. It is a separate step so that `main` never points at a branch that does not exist yet.
4. Existing plugin users keep their cached copy until the next release bumps the version (Claude Code detects updates by version), then `claude plugin update` moves them to the new tree.

Measured with a local git source on Claude Code 2.1.346: install prints no warning, 12 packages (62 MB) are installed, `gate-check` denies a force-push, and `thumbgate update --check` reports "installed as: plugin".

## Alternatives

- Remove `overrides` from the root `package.json`: reopens security alerts and changes `install.sh` installs. Rejected.
- Depend on the `thumbgate` package from npm or from a release tarball URL: npm is frozen at 1.93.0 while publishing is suspended, and Claude Code installs registry packages only.
- A `plugins/claude-code/` folder in `main` holding a copy of the package: duplicates about 15 MB in git on every change and drifts from the real code.
- An `archive` source with a sha256 pin: the hash is only known after the release asset exists, so `main` would be wrong between the release PR merging and the asset being built.

## Files

- `scripts/build-claude-plugin-dist.js` (new)
- `.github/workflows/claude-plugin-dist.yml` (new)
- `tests/build-claude-plugin-dist.test.js` (new)
- `package.json` (the `test:update-command` script runs the new test)
- `.changeset/claude-plugin-dist.md` (new)
- Follow-up PR: `.claude-plugin/marketplace.json` (the entry's `source`)

## Detailed Implementation Plan

Done in this change: the builder, the workflow, the test and the changeset. After merge: dispatch the workflow if the push did not trigger it, check that `git ls-remote --heads origin claude-plugin-dist` lists the branch, then run the real install against a local marketplace that points at it and confirm no warning, `node_modules` present and a denied force-push. Only then open the marketplace PR and re-run the same check against `IgorGanapolsky/ThumbGate` as the source. Rollback: revert the marketplace PR; the branch is inert.

## Risks and accepted trade-offs

The plugin's packages are fewer than the full package's, so features that need `better-sqlite3` or lancedb run in their reduced mode, as they already do for plugin users today. Transitive packages of the four dependencies are resolved at build time without our pins; they are pure JavaScript with a small tree, and the lockfile makes the install reproducible.
