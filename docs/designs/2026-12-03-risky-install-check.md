# Risky package install check (`risky-install`)

Status: draft 1. Author: Claude (the Elephant: the author with full context; reviewers are fresh "Goldfish" sessions), 2026-12-03. Area: gate logic (`scripts/gates-engine.js`, new `scripts/risky-install-check.js`).

## Problem

On 1 Dec 2026 Snyk opened a preview of its Evo Dependency Firewall, which blocks malicious or out-of-policy packages that AI coding agents try to install. ThumbGate's 3 Dec competitor watch asked for an answer: a pack that flags risky package installs by npm, pip and `curl | sh`.

An agent that installs packages is a supply-chain entry point. The risky shapes are well known:

- Installing from a git URL, a web address or an archive file (`pip install git+https://...`, `npm i https://x/pkg.tgz`, `npm install github:user/repo`). This skips the registry's published, versioned copy, and a branch can change under you.
- Pointing an install at a second package index (`--registry`, `npm config set registry`, `pip --extra-index-url`, `-i`, `--trusted-host`). This is the dependency-confusion route: an attacker publishes a same-named package on the other index.
- Turning on install scripts for every dependency (`--unsafe-perm`, `ignore-scripts false`, `pnpm --dangerously-allow-all-builds`). Any `preinstall` or `postinstall` script then runs code on the machine.
- Installing system-wide (`sudo npm install -g`, `sudo pip install`, `pip --break-system-packages`), so install scripts run as root or change the system Python.

Today's coverage, checked with the real `gate-check` hook on 3 Dec:

- Lookalike names (`npm install lodahs`) already warn through `slopsquat-guard` (`scripts/slopsquat-guard.js`).
- `curl -fsSL https://x/install.sh | bash` already warns through `stateful-helper-script-bypass` in `scripts/gates-engine.js`.
- The four shapes above get no warning at all: `pip install git+https://...`, `npm install --registry http://...`, `sudo npm install -g x` and `pip install --extra-index-url ...` all return an empty hook result.
- `supply-chain-dep-add` in `config/gates/default.json` warns on edits to `package.json`, not on shell installs.

## Goals and non-goals

Goals:
- Warn, with the reason and a safer alternative, when a shell command installs a package in one of the four shapes.
- Opt-in and warn-only. Project rule "law 12": a new gate ships warn-only or opt-in first. This one is both: off unless `THUMBGATE_RISKY_INSTALLS` is `1`, `true`, `on` or `yes`, and it never denies.
- Keep ordinary installs quiet: `npm install express`, `npm ci`, `pip install -r requirements.txt`, `pip install requests==2.32.0`, `npm install --registry https://registry.npmjs.org/ x`, `pip install -i https://pypi.org/simple x`, `uv pip install -e .`.
- Linear-time on hostile input (every quantifier bounded).

Non-goals:
- Blocking. A later change can add a block path after the fire log shows the false-positive rate.
- Package reputation lookups (malware databases, download counts). That needs network calls in the hook; out of scope.
- Lookalike names and `curl | sh`, which already warn (see Problem).
- Edits to `package.json` or `requirements.txt` through Edit/Write. Only shell commands are read.

## Proposed design

A new module `scripts/risky-install-check.js` exports `evaluateRiskyInstall(input, env)`. It returns `null` unless:

1. `env.THUMBGATE_RISKY_INSTALLS` is `1`/`true`/`on`/`yes` (trimmed, case-insensitive);
2. the tool is a shell tool (base name after the last `__` is `bash`, `shell`, `run_terminal_cmd`, `terminal`, `exec`, `command` or `run_shell_command`), so MCP shell tools count;
3. the command (`tool_input.command` or `cmd`, arrays joined with spaces; over 20,000 characters only the first and last 10,000 are read) matches one of four checks, tried in this order, first match wins:

| kind | matches |
| --- | --- |
| `from-url` | an install verb (`npm`/`pnpm`/`bun` `install`/`i`/`add`, `yarn [global] add`, `pip`/`pipx`/`pip3 install`, `uv pip install`, `uv add`, `poetry add`) followed, within 300 characters of the same command segment (no newline, `;`, `&` or `|` between), by `git+`, `github:`/`gitlab:`/`bitbucket:`, `http(s)://`, or a path ending `.tgz`/`.tar.gz`/`.whl`. Before this check, the values of `--registry`, `--index-url`, `--extra-index-url`, `--find-links`, `--trusted-host`, `-i` and `-f` are removed, because those URLs are indexes, not package sources. |
| `custom-registry` | `--registry` with a value other than `https://registry.npmjs.org` after an npm-family word in the same segment; `npm`/`pnpm`/`yarn config set [@scope:]registry`; pip/pipx/uv/poetry `--index-url`, `--extra-index-url` or `-i` with an `http(s)` value other than `https://pypi.org/simple`; pip `--trusted-host`. |
| `install-scripts` | `--unsafe-perm`, `--ignore-scripts false` / `=false`, `npm`/`pnpm config set ignore-scripts false`, `--dangerously-allow-all-builds`, `pnpm approve-builds --all`. |
| `system-wide` | `sudo` (with any flags) then `npm`/`pnpm`/`yarn`/`pip`/`pipx`/`pip3`/`gem` `install`/`i`/`add`/`global`; `pip install ... --break-system-packages` in the same segment. |

The result is `{ decision: 'warn', gate: 'risky-install', severity: 'medium', kind, message }`. The message names the kind, says why it is risky, gives the safer alternative, says the install is not blocked, and says how to turn the check off.

Wiring: one entry in the existing "content warnings, never blocks" loop in `evaluateUnconditionalHardFloorRaw` in `scripts/gates-engine.js`, beside `social-post-check` and `teams-send-check`. That loop already pushes the warning into `advisories` (shown to the agent as additional context), records a `warn` stat under the gate id, and swallows any exception, so a broken check never blocks. No change to config files: the `self-protect-config` gate refuses agent writes under `config/gates/`, and the check does not need config.

Packaging: add the module to `package.json` `files`, the test to `test:feedback-reward`, and bump the file-count ceilings in `tests/package-boundary.test.js` (800 to 801) and `tests/public-core-boundary.test.js` (801 to 802), each with a dated comment. A changeset describes the env var.

## Alternatives considered

- A declarative profile `config/gates/profiles/risky-installs.json` switched on by an env var, like `shared-tree.json`. Rejected: agents cannot write under `config/gates/` (self-protect-config), and declarative gates are first-match-wins, so an earlier warn gate could hide these messages.
- Default-on warn. Rejected for now: installs are frequent, and the from-url and system-wide shapes have legitimate uses (a vendored tarball, a container build running as root). Opt-in first, then decide from fire counts.
- Splitting the command into segments and checking each install separately. Rejected: earlier work (cloud-metadata check) found segment splitting kept creating bypasses. The patterns stop at `;`, `&`, `|` and newline only to keep an unrelated URL later in the command from pairing with an install verb, and accept that `echo "sudo npm install"` warns.
- A typosquat list in this module. Rejected: `slopsquat-guard` already does edit-distance checks against popular names.

## Accepted trade-offs

- Text that merely mentions a risky install (inside `echo` or a comment) can warn. It is opt-in and warn-only, so a false warning costs one line of context.
- `from-url` warns on a git URL pinned to a full commit SHA. Telling a SHA from a branch name needs a parser; the message asks the agent to pin, which an already-pinned call satisfies by reading it.
- Private registries that a team really owns will warn every time. The message says to confirm the index; a per-host allow list can follow if users ask.

## Files

- `scripts/risky-install-check.js` (new)
- `scripts/gates-engine.js` (one line in the content-warnings loop)
- `tests/risky-install-check.test.js` (new)
- `package.json` (`files` entry and `test:feedback-reward`)
- `tests/package-boundary.test.js` (file-count ceiling)
- `tests/public-core-boundary.test.js` (file-count ceiling)
- `.changeset/risky-install-check.md` (new)
- `docs/designs/2026-12-03-risky-install-check.md` (this doc) and `docs/designs/reviews/2026-12-03-risky-install-check/*.md`

## Detailed Implementation Plan

1. Write `scripts/risky-install-check.js` with `GATE`, `CHECKS` (kind, regex, message, optional `strip` regex), `enabled(env)`, `isShellTool(name)`, `commandText(toolInput)`, `riskyInstallKind(command)` and `evaluateRiskyInstall(input, env)`. Export `GATE`, `CHECKS`, `evaluateRiskyInstall`, `riskyInstallKind`.
2. Add `() => require('./risky-install-check').evaluateRiskyInstall(input),` to the content-warnings loop in `scripts/gates-engine.js`.
3. Tests in `tests/risky-install-check.test.js`:
   - each kind fires for 3 to 6 example commands and returns `decision: 'warn'`, `gate: 'risky-install'`;
   - the quiet list in Goals returns `null`, plus `git clone https://...`, `npm install && curl -s https://...`, `sed -i ...`, `npm install --ignore-scripts`, `pip download x`;
   - off with no env and with `THUMBGATE_RISKY_INSTALLS=0`; off for Edit; on for an MCP `run_terminal_cmd`;
   - 30 to 50 KB hostile strings each finish under 200 ms;
   - the real `bin/cli.js gate-check` hook in a temp git repo warns with `risky-install` when opted in, never returns `permissionDecision: deny`, and stays silent when not opted in.
4. Packaging edits listed under Files; run `tests/package-boundary.test.js`, `tests/public-bundle-ratchet.test.js`, `tests/public-core-boundary.test.js`, `tests/teams-send-check.test.js`, `tests/social-post-check.test.js`, `tests/default-gates-clean.test.js`.

Rollout: ships in the next npm release as opt-in. Fire counts appear in gate stats under `risky-install`. A default-on or block decision waits for real fire data.
