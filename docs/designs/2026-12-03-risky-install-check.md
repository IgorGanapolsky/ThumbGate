# Risky package install check (`risky-install`)

Status: draft 2 (after the round-1 comprehension and adversarial reviews). Author: Claude (the Elephant: the author with full context; reviewers are fresh "Goldfish" sessions), 2026-12-03. Area: gate logic (`scripts/gates-engine.js`, new `scripts/risky-install-check.js`).

## Problem

On 1 Dec 2026 Snyk opened a preview of its Evo Dependency Firewall (reported in the project's competitor-watch note `grok-bot/intel/2026-12-03.md`), which blocks malicious or out-of-policy packages that AI coding agents try to install. ThumbGate's 3 Dec competitor watch asked for an answer: a pack that flags risky package installs by npm, pip and `curl | sh`.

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
- Fast on hostile input: every repeat is bounded (`{0,300}`, `{1,500}` and similar), and tests require 20-50 KB hostile strings to finish under 200 ms each.

Non-goals:
- Blocking. A later change can add a block path after the fire log shows the false-positive rate.
- Package reputation lookups (malware databases, download counts). That needs network calls in the hook; out of scope.
- Lookalike names and `curl | sh`, which already warn (see Problem).
- Local archives (`yarn add ./vendor/x.tgz`, `pip install ./dist/x.whl`): a file already on disk is not a new source.
- Edits to `package.json` or `requirements.txt` through Edit/Write. Only shell commands are read.

## Proposed design

A new module `scripts/risky-install-check.js` exports `evaluateRiskyInstall(input, env = process.env)`. `input` is the hook input: the tool name in `tool_name` (or `toolName`), the arguments in `tool_input` (or `toolInput`). It returns `null` unless:

1. `env.THUMBGATE_RISKY_INSTALLS` is `1`/`true`/`on`/`yes` (trimmed, case-insensitive);
2. the tool is a shell tool (base name after the last `__` is `bash`, `shell`, `run_terminal_cmd`, `terminal`, `exec`, `command` or `run_shell_command`), so MCP shell tools count;
3. the command (`tool_input.command` or `cmd`, arrays joined with spaces; over 20,000 characters only the first and last 10,000 are read) matches one of four checks, tried in this order, first match wins:

| kind | matches |
| --- | --- |
| `from-url` | an install verb or a fetch-and-run runner followed, within 300 characters of the same command segment (no newline, `;`, `&` or `|` between), by `git+`, `github:`/`gitlab:`/`bitbucket:` or `http(s)://`. Verbs: `npm`/`pnpm`/`bun` with `install` or any npm alias (`i`, `in`, `ins` ... `isntall`, `add`); `yarn [global] add`; `pip`, `pip3`, `pip3.12`, `pipx`, `python[3] -m pip` `install`; `uv pip install`, `uv add`, `uv tool install`; `poetry add`; runners `npx`, `pnpm dlx`, `bunx`, `uvx`, `pipx run`. Before this check, option values that are not package sources are removed: `--registry`, `--index-url`, `--extra-index-url`, `--default-index`, `--index`, `--find-links`, `--trusted-host`, `--proxy`, `--https-proxy`, `--cert`, `--cache`, `--@scope:registry`, and `-i`/`-f` only after a pip or uv word (case-sensitive, so `-I` and npm's `-f` keep their argument). |
| `custom-registry` | an npm-family word then `--registry` or `--@scope:registry` with a value that is not the public default; `npm`/`pnpm`/`yarn config set [@scope:]registry` or `npmRegistryServer` to a non-default value; the npm registry environment variable (`npm_config_registry`, scoped too), pip's index-URL and extra-index-URL variables, and uv's index variables, set inline to a non-default value; a pip/pipx/uv/poetry word then `--index-url`, `--extra-index-url`, `--default-index`, `--index` or `-i` with a non-default `http(s)` value; `--find-links`/`-f` with an `http(s)` value; `--trusted-host` or `--allow-insecure-host`. Defaults: a value counts as the public default when it starts (after an optional quote) with `https://registry.npmjs.org` or `https://registry.yarnpkg.com` followed by `/`, a quote, whitespace or the end, or with `https://pypi.org/simple`. Any other spelling (http, another host) warns. |
| `install-scripts` | `--unsafe-perm` (not `--unsafe-perm=false`), `--ignore-scripts false` / `=false`, `npm`/`pnpm config set ignore-scripts false`, `--dangerously-allow-all-builds`, `pnpm approve-builds --all`. |
| `system-wide` | `sudo`, then within 160 characters of the same segment an npm-family install or global verb, a pip install (including `python3 -m pip` and a path such as `/usr/bin/pip`), or `gem install`. This covers `sudo -u root ...` and `sudo env PATH=... ...`. Also `pip install ... --break-system-packages` in the same segment. |

The result is `{ decision: 'warn', gate: 'risky-install', severity: 'medium', kind, message }`. The message names the kind, says why it is risky, gives the safer alternative, says the install is not blocked, and says how to turn the check off.

Wiring: one entry in the existing "content warnings, never blocks" loop in `evaluateUnconditionalHardFloorRaw` (that function hosts the never-blocking content checks as well as the hard floors) in `scripts/gates-engine.js`, beside `social-post-check` and `teams-send-check`. That loop already pushes the warning into `advisories` (shown to the agent as additional context), records a `warn` stat under the gate id, and swallows any exception, so a broken check never blocks. No change to config files: the `self-protect-config` gate refuses agent writes under `config/gates/`, and the check does not need config.

Packaging: add the module to `package.json` `files`, the test to `test:feedback-reward`, and bump the file-count ceilings in `tests/package-boundary.test.js` (npm package files, 800 to 801) and `tests/public-core-boundary.test.js` (public-tree runtime files, 801 to 802), each with a dated comment. Only the module ships in the package; the test and docs do not. A changeset describes the env var.

## Alternatives considered

- A declarative profile `config/gates/profiles/risky-installs.json` switched on by an env var, like `shared-tree.json`. Rejected: agents cannot write under `config/gates/` (self-protect-config), and declarative gates are first-match-wins, so an earlier warn gate could hide these messages.
- Default-on warn. Rejected for now: installs are frequent, and the from-url and system-wide shapes have legitimate uses (a vendored tarball, a container build running as root). Opt-in first, then decide from fire counts.
- Splitting the command into segments and checking each install separately. Rejected: earlier work (cloud-metadata check) found segment splitting kept creating bypasses. The patterns stop at `;`, `&`, `|` and newline only to keep an unrelated URL later in the command from pairing with an install verb, and accept that `echo "sudo npm install"` warns.
- A typosquat list in this module. Rejected: `slopsquat-guard` already does edit-distance checks against popular names.

## Accepted trade-offs

- Text that merely mentions a risky install (inside `echo` or a comment) can warn. It is opt-in and warn-only, so a false warning costs one line of context.
- `from-url` warns on a git URL pinned to a full commit SHA. Telling a SHA from a branch name needs a parser; the message asks the agent to pin, which an already-pinned call satisfies by reading it.
- `npm config set registry https://registry.npmjs.org/` (restoring the default) is quiet by the default rule.
- Private registries that a team really owns will warn every time. The message says to confirm the index; a per-host allow list can follow if users ask.

## Known gaps (evasion)

This is a warn-only signal for an honest but careless agent, not a wall against a hostile one. Known ways past it:
- Writing `.npmrc`, `.yarnrc.yml`, `pip.conf` or `uv.toml` through the shell or an Edit, then installing normally.
- Exporting a registry variable in an earlier command, or in a script the command runs.
- An install placed in the unread middle of a command longer than 20,000 characters (only the first and last 10,000 are read).
- Shell indirection: variables, `eval`, aliases, `$(...)`.
- Tool names outside the shell list (`exec_command`, `local_shell`) unless the hook's tool-name canonicalizer maps them to Bash first.

Opt-in and warn-only keep the cost of these gaps low; registry-side blocking (Snyk's approach) is a different layer.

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
   - every example the round-1 adversarial review raised (`-I`/`-f` before a URL, `--find-links`, scoped and environment-variable registries, `sudo -u`, `sudo env`, `python3 -m pip`, npm aliases, `npx github:`, `uvx --from git+`) is named, and its false positives (`--proxy`, local archives, `--unsafe-perm=false`, the quoted default registry) stay quiet;
   - 20 to 50 KB hostile strings, including 50 repeated install verbs before a long token, each finish under 200 ms;
   - the real `bin/cli.js gate-check` hook in a temp git repo warns with `risky-install` when opted in, never returns `permissionDecision: deny`, and stays silent when not opted in.
4. Packaging edits listed under Files; run `tests/package-boundary.test.js`, `tests/public-bundle-ratchet.test.js`, `tests/public-core-boundary.test.js`, `tests/teams-send-check.test.js`, `tests/social-post-check.test.js`, `tests/default-gates-clean.test.js`.

Rollout: ships in the next npm release as opt-in. Fire counts appear in gate stats under `byGate['risky-install']` (shown by `npx thumbgate blocks --all` and the dashboard). A default-on or block decision waits for real fire data.

<!-- design-review
verdict: GO
doc_sha256: 9aeb9b7cc6a3fc4e7f82396ffb3b701ec91730da944f1ccd8e866fb36ac25417
author_run: session_01XTbxEZVEGhg7JwN5Gkrq6N
stamped_at: 2026-12-03T20:58:36Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-03-risky-install-check/comprehension.md
report_sha256 comprehension: 06c0fc45fe3d5a67f1f3c972cbe4687f134dcc946270a056ed3d2f6206f5336e
review adversarial: docs/designs/reviews/2026-12-03-risky-install-check/adversarial.md
report_sha256 adversarial: 96a34c00778f6c826a20a19eeb2ae146b7336b9890e1c8b05d5af473b48b1164
review readiness: docs/designs/reviews/2026-12-03-risky-install-check/readiness.md
report_sha256 readiness: bb9e0d7890e5f475e0945fc5a7ac35c9625c82cc2fd2bf46ae62472f5903c3d2
-->
