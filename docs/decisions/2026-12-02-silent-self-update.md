# Silent self-update (2 Dec 2026)

Igor, 2 Dec 2026: "how do our users get updates to thumbgate automatically? ... so that our users aren't bothered nor confused."

## Problem

ThumbGate already refreshed the hook runtime (`~/.thumbgate/runtime`) in the background, but:

- hooks asked npm only once every 24 hours, while releases ship several times a day;
- only the runtime copy checked; global `npm i -g`, npx-cache and marketplace-plugin copies kept running the version they were installed with, so `thumbgate` on PATH and the hooks could disagree;
- a new version was swapped in after checking only its `package.json` version, with no run of the new code and no way back;
- nothing stopped a bad or hijacked publish from reaching every machine within the day;
- npm 12 refuses dependency install scripts by default (EALLOWSCRIPTS), which broke the background install on Igor's Mac;
- `check-update` fell back to the GitHub release tag, which can exist before npm serves the version.

## What mature tools do (research)

| Tool | Check | Apply | Safety | Off switch |
|---|---|---|---|---|
| Claude Code native installer | startup + periodically | background download, takes effect next start | `stable` channel (about a week old), `minimumVersion` floor | `DISABLE_AUTOUPDATER=1` |
| Claude Code plugins | after first message, random delay up to 10 min | next launch or `/reload-plugins` | third-party marketplaces off by default | `autoUpdate` per marketplace |
| Chrome | about every 5 hours | background, on restart | staged rollout, signed updates | policy |
| pnpm 10.16+ | n/a | n/a | `minimumReleaseAge` (1 day by default in current docs): most malware is caught within hours | `minimumReleaseAge: 0` |
| npm 12 | n/a | n/a | dependency install scripts off unless allowed | `allowScripts` |
| Homebrew / VS Code / Sparkle | daily or on launch | background or prompt | signed artifacts | per-app setting |

Sources: [Claude Code setup](https://code.claude.com/docs/en/setup), [plugin loading](https://code.claude.com/docs/en/plugins/loading), [pnpm supply-chain security](https://pnpm.io/supply-chain-security), [npm install-scripts](https://docs.npmjs.com/cli/v12/commands/npm-install-scripts), [npm provenance](https://docs.npmjs.com/generating-provenance-statements).

## Design

1. **One self-updating copy.** The hook runtime is the copy that updates. Any older copy (global, npx cache, plugin, hooks pinned to `npm exec thumbgate@x`) hands the whole command to the runtime when the runtime is newer (`scripts/runtime-delegate.js`, Volta-style). stdin/stdout pass straight through. Not in CI, not from a git checkout. Off: `THUMBGATE_NO_DELEGATE=1`.
2. **Off the hot path.** `gate-check` and `session-start` read one small state file; at most every 4 hours (every hour while a seen release cools down) they start a detached child. The hook never waits.
3. **Only what npm serves.** The child asks `npm view thumbgate@latest` through the user's own npm config (mirrors, proxies). A GitHub tag never counts.
4. **Supply-chain checks.** Install only a version with npm provenance (`dist.attestations`, every release since trusted publishing has it), never a deprecated one, and only after this machine has seen it as `latest` for an hour (local cooldown; the newest matured version wins, so a 20-minute release train cannot starve it). `THUMBGATE_UPDATE_MIN_AGE_MINUTES` tunes the cooldown; `THUMBGATE_UPDATE_ALLOW_UNSIGNED=1` is for mirrors without attestations.
5. **Kill switch.** `npm deprecate thumbgate@x "<why>"` makes every runtime on x roll back to `latest` on its next check, with no cooldown.
6. **Atomic install with self-test and rollback.** Install into `runtime.next-*`; if npm's install scripts are refused (npm 12), retry with `--ignore-scripts` (hooks need none). Run the new CLI the way a hook does in a throwaway HOME: `version` must print the target and a harmless `gate-check` must exit 0 with JSON. Swap by rename, keep the old runtime at `runtime.prev`, run the self-test again, and put the old runtime back if it fails.
7. **One line, once.** The next session start shows `ThumbGate updated to v1.73.0 (was v1.69.0).` as a Claude Code `systemMessage`. Nothing else is printed.
8. **Off switches.** `THUMBGATE_NO_AUTO_UPDATE=1`, `THUMBGATE_AUTO_UPDATE=0`, or `{"autoUpdate": false}` in `~/.thumbgate/config.json`. CI never updates.

## Alternatives considered

- **Silently `npm i -g` the global install.** Needs a writable global prefix (often sudo) and races other npm runs. Delegating to the runtime gives the same result with no permissions.
- **Read publish times from the registry for the cooldown.** `time` is only in the full packument (11 MB for ThumbGate), too heavy for a background check every few hours. The local first-seen time is cheap and conservative.
- **Day-long cooldown like pnpm.** ThumbGate releases are all built by GitHub Actions with provenance, so a stolen token alone can't publish an installable version; an hour catches our own bad releases (deprecate) without leaving users a day behind.
- **Prompting the user.** Rejected: Igor's requirement is that users are neither bothered nor confused.

## Files

- `scripts/runtime-auto-update.js`: cadence, cooldown, provenance, kill switch, self-test, rollback, notice, off switches.
- `scripts/runtime-delegate.js`: hand-off from older copies to the runtime.
- `bin/cli.js`: hand-off at start-up; one-line notice at session start.
- `scripts/check-update.js`: npm decides what is available, never the GitHub tag.
- `tests/silent-self-update.test.js`, `tests/runtime-auto-update.test.js`.

## Editor extensions

The VS Code Marketplace and Open VSX extension publishes on every release from `publish-ide-marketplace.yml` (VS Code Marketplace via Trusted Publishing, Open VSX via `OVSX_PAT`). On 2 Dec 2026 both listed 1.72.0, and VS Code and Cursor update extensions automatically by default. The extension starts the MCP server as `thumbgate@latest`, so it never needs a version npm does not serve yet.

## Addendum 2026-12-10: GitHub release channel as a second source

npm's publisher was suspended on 2026-12-08, so npm `latest` stopped moving. `scripts/channel-update.js` lets the same updater read the `channel-github` release (see `docs/designs/2026-12-10-github-tarball-channel.md`) when npm's `latest` is not ahead of the runtime.

- A channel version installs only if it is newer than both the runtime and npm's `latest`, after the same local cooldown (counted from first sight, since the channel has no publish time), through the same staged install, self-test and rollback.
- The tarball has no npm provenance. Its checks are TLS to github.com, a SHA-256 that must agree in `latest.txt` and the `.sha256` file, and the SHA-256 of the downloaded bytes. That is an integrity check, not a signature; attestations are a promised follow-up (2026-12-17).
- A deprecated npm `latest` blocks the channel. A bad channel version is withdrawn by moving `latest.txt` back (`config/channel-withdrawn.txt`); a runtime already on it does not roll back by itself yet.
- Opt out with `THUMBGATE_UPDATE_CHANNEL=0`; the existing auto-update opt-outs apply too.
- `THUMBGATE_CHANNEL_BASE_URL` may point the channel at another `https://` origin (mirrors, tests). Trust then rests on that origin; the SHA-256 files come from the same place, so they remain an integrity check, not a signature.
- A matured older channel version installs when a newer pointer would otherwise restart the cooldown; its checksum is read from its own `.sha256` file.
