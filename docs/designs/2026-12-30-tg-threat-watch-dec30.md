# Add UI-TARS / fake-CLI denylists, HTTP MCP Host-header check, and orbitron.config.json git block

## Problem

Four concrete Dec 30 2026 threat-watch gaps (Linear `AGENT-5018`) remain uncovered on `main` (`123793a`):

1. **Unpatched ByteDance UI-TARS npm packages (`CVE-2026-81735`, CVSS 10.0; `GHSA-h392-jwjc-v348`, CVSS 9.6):** ByteDance's UI-TARS `@agent-infra` MCP server packages (`mcp-http-server@1.2.4`, `@agent-infra/mcp-server-commands@1.2.29`, and `@agent-infra/mcp-server-filesystem@1.2.29`) bind every network interface without authentication and lack HTTP `Host`-header validation (enabling DNS rebinding). Upstream fixes merged on GitHub were never published to npm before archival (`https://pluto.security/blog/cvss-10-in-bytedance/`, referenced in PR `#7227`). Installing or executing them via `npm`, `pnpm`, `yarn`, `bun`, `npx`, `pnpx`, `bunx`, `npm exec`, `npm x`, `pnpm dlx`, `pnpm exec`, `yarn dlx`, or `bun x` is not denied by `scripts/security-baseline.js`.
2. **Fake AI coding CLI npm packages:** `codebuff-cli`, `orbitron-tui`, `orbitron-cli`, `agent-free`, `prime-coding-agent`, `replit-agent`, and `apex-dev@3.10.47` (still live) impersonate coding assistants to harvest local credentials and API keys. None are in `KNOWN_MALICIOUS_PACKAGES`, and `knownMalicious()` strips from the first `@`, which turns scoped package names such as `@agent-infra/mcp-server-commands@1.2.29` into `""`.
3. **HTTP MCP servers missing explicit `--host 127.0.0.1` and DNS rebinding / `Host`-header protection:** PR `#7227` (`AGENT-4926`) added `agent-server-network-exposed` to warn on `aegra dev` (an `aegra-cli` dev server whose `.env.example` sets `HOST=0.0.0.0`) and MCP servers with `--port` lacking `--host 127.0.0.1`, `--host localhost`, or `--host ::1`. Two gaps remain:
   - An HTTP MCP server launched with `--host localhost`, `--host ::1`, or `--host 127.0.0.1` without DNS rebinding / `Host`-header protection stays silent (the official MCP TypeScript SDK leaves `Host`-header validation off by default).
   - HTTP MCP servers launched with `--http`, `--sse`, or `--transport http|sse|streamable-http` (without `--port`) are not flagged at all.
4. **Staging or committing `orbitron.config.json`:** Associated with the `orbitron-tui` / `orbitron-cli` fake AI coding CLI campaign, `git add orbitron.config.json`, `git stage orbitron.config.json`, explicit `git commit` pathspecs, and `git update-index --add|--cacheinfo` referencing `orbitron.config.json` are currently allowed by `checkGit()` in `scripts/security-baseline.js`.

## Terms

- **Evaluation layers (`gate-check`):** `node bin/cli.js gate-check` evaluates two layers:
  1. **Declarative gates** (`config/gates/default.json`, run by `evaluateGates` in `scripts/gates-engine.js`). Gates run in file order; the first matching `warn` or `block` ends the loop (`log` and `ask` do not), so warn gates must stay after every shipped block gate to avoid swallowing a block. `gateMatchCandidates()` tests the raw command plus canonicalized copies (including copies with leading `NAME=value` env assignments and wrappers stripped). `compileGatePattern()` accepts a leading `(?ims)` inline flag.
  2. **Security baseline** (`scripts/security-baseline.js`, run by `evaluateSecurityBaseline`). A pure, synchronous, filesystem-free shell parser producing `deny` or `ask` findings with a `tier` (`catastrophic`, `high`, `medium`). `gate-check` merges the baseline after declarative gates: a baseline `deny` or `ask` overrides a declarative `warn` or `allow`. Under `THUMBGATE_ENFORCEMENT=warn`, non-`catastrophic` baseline findings (including `tier: 'high'`) are demoted to warnings.
- **Gate schema fields (`config/gates/default.json`):** `layer` (`Execution`, `Supply Chain`, etc.) and `severity` (`medium`, `high`, `critical`) are descriptive labels; `toolNames` filters tools (here `["Bash"]`); `action` is `block`, `warn`, `log`, or `ask`.
- **Warning budget & strict warnings:** `scripts/warn-budget.js` caps displayed warnings (first hit per gate per session, at most 8 per session); stats still count every hit. `STRICT_ASK_WARNING` in `scripts/gate-check-core.js:70` turns a warning into an `ask` in strict/live mode when its text contains `destructive_delete|data_loss|data-loss|secret|high_risk_action|warehouse-catalog-delete|db-raw-sql-no-migration`.
- **Protected gate-logic path:** Any path listed in `config/design-review-policy.json` under `areas.gate-logic` (here `scripts/security-baseline.js` and `config/gates/default.json`). Changes of 20+ lines require this stamped design doc (`node scripts/design-review-gate.js stamp|verify|check`).
- **Existing test constants (`tests/warn-gates-instruction-files-secrets.test.js`):** `FILE_GATE = 'agent-instruction-file-write'`, `SERVER_GATE = 'agent-server-network-exposed'`, and new `MCP_HOST_GATE = 'mcp-http-missing-host-protection'`.
- **Precedent PR `#6400`:** Added `TG-SEC-07` supply-chain checks (including `KNOWN_MALICIOUS_PACKAGES`) to `scripts/security-baseline.js` as a `patch` changeset.
- **Risk taxonomy (`config/risk-taxonomy.json`):** `tests/risk-taxonomy.test.js` requires every gate in `config/gates/default.json` to map to exactly one risk. `mcp-http-missing-host-protection` maps to `privilege-escalation` alongside `agent-server-network-exposed`, because an exposed or DNS-rebindable unauthenticated HTTP MCP server hands local tool execution to an untrusted caller.
- **Verification scripts:** `scripts/codeql-preflight.js` checks changed JS files for CodeQL-class issues (command injection, ReDoS, URL substring checks, incomplete escaping); `scripts/design-review-gate.js` validates this design doc and its three Goldfish review reports (`tests/design-review-gate.test.js` tests the gate itself).
- **Fresh temporary `HOME`:** `gate-check` reads user stats, learned gates, and extra gates from `$HOME/.thumbgate/`; using a fresh `mkdtemp` `HOME` isolates smoke tests from local machine state.

## Goals and non-goals

**Goals:**
1. Deny installs and package-runner executions (with or without `-y`) of the 3 unpatched UI-TARS packages (affected/unpinned/range specs) and the 7 fake AI coding CLI npm packages.
2. Deny `git add`, `git stage`, explicit `git commit` pathspecs, and `git update-index --add|--cacheinfo` targeting `orbitron.config.json`.
3. Warn (never block) on HTTP MCP launches lacking both explicit `--host 127.0.0.1` (without a non-`127.0.0.1` `--host` override) and an enabled DNS rebinding / `Host`-header protection flag or identifier.

**Non-goals:**
- Inspecting filesystem contents (`git add .` / `-A` / `-u`, `--pathspec-from-file` contents, `.env` files) or runtime SDK configs during evaluation.
- Fixing `knownMalicious()` for legacy entries in `KNOWN_MALICIOUS_PACKAGES` (none are currently scoped; tracked as deferred debt).
- Covering PyPI/Cargo/Gem packages in the npm-specific denylists.
- Promoting `mcp-http-missing-host-protection` to `ask` or `deny` without real noise data.
- Changing `scripts/agent-security-hardening.js` (`BLOCKED_PACKAGES` there is only read by `attestDependency()`, not `gate-check` or `evaluateSecurityBaseline`).

## Proposed design

### 1. Package parsing, runner extensions, and denylists in `scripts/security-baseline.js`

Normalize `cmd` once inside `checkSupplyChain()` and `packageRunner()`:
- `const pmCmd = String(cmd || '').toLowerCase().replace(/\.(?:cmd|exe)$/i, '');` so Windows shims (`npm.cmd`, `npx.cmd`, `pnpm.cmd`, `yarn.cmd`, `bun.cmd`, `bunx.cmd`, `pnpx.cmd`) are handled identically to POSIX binaries.

Extend `packageRunner(argv)`:
- Use `pmCmd` instead of raw `cmd`.
- Extend `manager` from `npm|pnpm` to `npm|pnpm|yarn|bun` (using `pmCmd`).
- Support `yarn dlx`, `bun x`, and `pnpm exec` alongside existing `npx`, `pnpx`, `bunx`, `uvx`, `npm exec`, `npm x`, and `pnpm dlx`.
- Return `downloads: boolean` (`true` for `npx`, `pnpx`, `bunx`, `uvx`, `npm exec`, `npm x`, `pnpm dlx`, `yarn dlx`, `bun x`; **`false` for `pnpm exec`**) so `pnpm exec <local-tool>` is checked against the denylist without triggering false-positive `tg-sec-unvetted-exec` prompts (which Codex escalates to hard `deny` via `forCodex()`).
- Change the `-p` check to `(pmCmd !== 'npm' || afterSub) && flag === '-p'`, treating `-p` as `--package` after `npm exec` / `npm x` while keeping `-p` as `--parseable` before the subcommand. That closes `npm exec foo -p codebuff-cli`.
- Note: `packages` already holds bare package values (with `-p` / `--package=` stripped by `packageRunner()`).

Add leading-flag skipping in `checkSupplyChain()`:
- Helper `nodePmSubcommand(pmCmd, argv)` skips leading package-manager flags before reading the subcommand and returns `{ sub, argStart }`:
  - Known value-taking leading flags for `npm|pnpm|yarn|bun`: `--prefix`, `--dir`, `--cwd`, `--registry`, `--cache`, `--userconfig`, `--loglevel`, `--filter`, `--reporter`, `--workspace`, `-C`, `-w` (except `pnpm -w`), and unknown `--name` flags without `=` when not followed by a subcommand or flag. Skip the next arg **only when `!flag.includes('=')`**.
  - Unwrap `yarn global` and `yarn workspace <pkg>`, looping past any interleaved leading flags before reading `sub` (`add`, `install`, `i`) and `argStart`.
  - Inside `checkSupplyChain()`, replace raw `cmd` checks on lines `2461`, `2464`, `2475` (`isNodePm`), `2478`, `2497`, `2526`, and `2532` with `pmCmd`, and slice `pkgs` from `argStart` when `isNodePm` is true (keeping existing index `3` for `python`/`python3`/`uv pip` and `2` otherwise).
  - Closes `npm --prefix /tmp/x install codebuff-cli`, `npm --registry https://registry.npmjs.org add apex-dev@3.10.47`, `pnpm --dir app add @agent-infra/mcp-server-commands`, `yarn --cwd app add orbitron-tui`, `yarn global add codebuff-cli`, `yarn workspace app add codebuff-cli`, and `bun --cwd app add agent-free`.

Add pure, zero-dependency helpers beside `KNOWN_MALICIOUS_PACKAGES`:
- `parseNpmPackageSpec(raw)`:
  - Trims whitespace and loops stripping `^(?:npm:|(?:@[^@/]+\/[^@]+|[^@]+)@npm:)` case-insensitively (handles `npm:...`, `NPM:...`, `alias@npm:...`, `@scope/alias@npm:...`, and chained `a@npm:b@npm:...`).
  - Lowercases the name. For scoped specs starting with `@`, finds `/` and splits at the first `@` after `/`. For unscoped specs, splits at the first `@`.
  - Returns `{ name, version }` where `version` is trimmed and lowercased, or `null` when absent.
- `parseSemver(raw)`:
  - Strips optional leading `v` or `=` and any build metadata (`+...`).
  - Matches `/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/`. Returns `{ major, minor, patch, pre }` (with `pre` split on `.` or `null`) or `null`.
- `compareSemver(a, b)`:
  - Parses both inputs with `parseSemver()`. Returns `null` if either fails.
  - Compares `major`, `minor`, `patch` numerically. If equal: no prerelease > has prerelease; if both have prerelease, compares dot-separated identifiers per SemVer 2.0.0 (numeric identifiers compare numerically, numeric < non-numeric, non-numeric compare lexicographically, shorter array < longer array when prefix matches). Returns `-1`, `0`, or `1`.
- `parsePartialMajorMinor(raw)`:
  - For wildcard/partial versions (`3`, `3.x`, `3.10`, `3.10.x`, `4.x`, `4`), parses leading major (and optional minor) after stripping `v`/`=` and trailing `.x`/`.*`. Returns `{ major, minor }` (`minor` may be `null`) or `null`.
- `branchMatchesUnpatched(branch, maxVersion)` (single comparator branch):
  - Missing, empty, `latest`, `next`, `*`, `x` -> `true`.
  - Hyphen range (`a - b`): if `parseSemver(a)` succeeds, returns `compareSemver(a, maxVersion) <= 0`; else `true` (fail closed).
  - Multiple whitespace-separated comparators (e.g., `>=1.2.5 <2.0.0`): fails closed (`true`) unless every comparator is parsed and at least one is `>` with `cmp >= 0` or `>=` with `cmp > 0` (explicitly excluding `<= maxVersion`).
  - Single comparator: parses optional leading operator (`<=`, `>=`, `<`, `>`, `^`, `~`, `=`), strips optional `v`:
    - If `parseSemver(rest)` succeeds, let `cmp = compareSemver(rest, maxVersion)`:
      - `>`: `cmp < 0`
      - `>=`: `cmp <= 0`
      - `<` or `<=`: `true`
      - `''`, `'='`, `'^'`, `'~'`: `cmp <= 0`
    - Else if `parsePartialMajorMinor(rest)` succeeds, compares against `maxVersion`'s `major`/`minor` (`>` requires strictly less; `>=`/`''`/`=`/`^`/`~` requires `<=`; `<`/`<=` returns `true`).
    - Else returns `true` (fail closed on dist-tags like `canary`).
- `isUnpatchedVersion(specVersion, maxVersion)`:
  - Returns `true` if `specVersion` is missing/empty, or if splitting on `||` yields ANY branch where `branchMatchesUnpatched(branch.trim(), maxVersion)` is `true`.
- `branchMatchesMalicious(branch, blockedVersion)`:
  - Missing, empty, `latest`, `next`, `*`, `x` -> `true`.
  - Hyphen range (`a - b`): if both parse with `parseSemver`, returns `compareSemver(a, blockedVersion) <= 0 && compareSemver(blockedVersion, b) <= 0`; else `true` (fail closed).
  - Multiple whitespace-separated comparators: fails closed (`true`) unless every comparator is parsed and at least one comparator explicitly excludes `blockedVersion` (e.g., `>3.10.47`, `>=3.10.48`, `<3.10.47`, `<=3.10.46`).
  - Single comparator: parses optional leading operator (`<=`, `>=`, `<`, `>`, `^`, `~`, `=`), strips optional `v`:
    - If `parseSemver(rest)` succeeds, let `cmp = compareSemver(rest, blockedVersion)` and `b = parseSemver(blockedVersion)`, `s = parseSemver(rest)`:
      - `''` or `'='`: `cmp === 0`
      - `'^'`: `cmp <= 0 && (b.major > 0 ? s.major === b.major : (b.minor > 0 ? s.major === 0 && s.minor === b.minor : cmp === 0))`
      - `'~'`: `cmp <= 0 && s.major === b.major && s.minor === b.minor`
      - `'<'`: `cmp > 0`
      - `'<='`: `cmp >= 0`
      - `'>'`: `cmp < 0`
      - `'>='`: `cmp <= 0`
    - Else if `parsePartialMajorMinor(rest)` succeeds (`p`), compares against `(b.major, b.minor)`:
      - When `p.minor === null` (e.g. `3`, `3.x`, `4`, `4.x`): `''`/`=`/`^`/`~` -> `p.major === b.major`; `<` -> `p.major > b.major`; `<=` -> `p.major >= b.major`; `>` -> `p.major < b.major`; `>=` -> `p.major <= b.major` (so for `3.10.47`: `<3` is `false`, `<=3` is `true`, `>3` is `false`, `>=3` is `true`, `<4` is `true`, `4.x` is `false`).
      - When `p.minor !== null` (e.g. `3.10`, `3.10.x`): `''`/`=`/`^`/`~` -> `p.major === b.major && p.minor === b.minor`; `<` -> `p.major > b.major || (p.major === b.major && p.minor > b.minor)`; `<=` -> `p.major > b.major || (p.major === b.major && p.minor >= b.minor)`; `>` -> `p.major < b.major || (p.major === b.major && p.minor < b.minor)`; `>=` -> `p.major < b.major || (p.major === b.major && p.minor <= b.minor)`.
    - Else returns `true` (fail closed on dist-tags).
- `matchesMaliciousVersion(specVersion, blockedVersion)`:
  - Returns `true` if `specVersion` is missing/empty, or if splitting on `||` yields ANY branch where `branchMatchesMalicious(branch.trim(), blockedVersion)` is `true`.

Constants:
- `KNOWN_MALICIOUS_NPM_PACKAGES = new Set(['codebuff-cli', 'orbitron-tui', 'orbitron-cli', 'agent-free', 'prime-coding-agent', 'replit-agent'])` — always emits `add(ctx, 'deny', 'tg-sec-known-malicious-package', ..., { tier: 'high' })`.
- `KNOWN_MALICIOUS_VERSIONED_NPM_PACKAGES = { 'apex-dev': { version: '3.10.47', reason: 'malicious fake AI coding CLI npm package (apex-dev@3.10.47, still live)' } }` — emits `add(ctx, 'deny', 'tg-sec-known-malicious-package', ..., { tier: 'high' })`.
- `KNOWN_VULNERABLE_NPM_PACKAGES`:
  - `'mcp-http-server': { maxVersion: '1.2.4', advisory: 'CVE-2026-81735 (CVSS 10.0) / GHSA-h392-jwjc-v348 (CVSS 9.6)' }`
  - `'@agent-infra/mcp-server-commands': { maxVersion: '1.2.29', advisory: 'CVE-2026-81735 (CVSS 10.0) / GHSA-h392-jwjc-v348 (CVSS 9.6)' }`
  - `'@agent-infra/mcp-server-filesystem': { maxVersion: '1.2.29', advisory: 'CVE-2026-81735 (CVSS 10.0) / GHSA-h392-jwjc-v348 (CVSS 9.6)' }`
  — emits `add(ctx, 'deny', 'tg-sec-vulnerable-package', ..., { tier: 'high' })` recommending stdio mode instead of HTTP.

Helper `checkBlockedNpmPackage(raw, ctx)` returns `true` if it emitted a `deny`, else `false`:
1. In `checkSupplyChain()` inside `if (installing)` when `isNodePm` is true: if `checkBlockedNpmPackage(p, ctx)` returns `true`, `continue` (skips `knownMalicious(p)` and `typosquatOf(p)` for that package so only the `deny` finding is recorded).
2. In `checkSupplyChain()` in the package-runner block (`if (commandIndex > 0 && /^(npx|pnpx|bunx|npm|pnpm|yarn|bun)$/.test(pmCmd))`), **outside** the `-y` / `--yes` guard, track `const seenDeniedNames = new Set()` and `let blockedRunner = false;`. For each candidate in `[...packages, argv[commandIndex] || ''].filter(Boolean)`, parse its normalized package name with `parseNpmPackageSpec(c).name`, skip only if `seenDeniedNames.has(name)` (never record non-denied names, so `apex-dev@4.0.0` cannot shadow `apex-dev@3.10.47`), and if `checkBlockedNpmPackage(c, ctx)` returns `true`, add `name` to `seenDeniedNames` and set `blockedRunner = true`. Gate `tg-sec-unvetted-exec` on `runner.downloads && (argv.some((a) => a === '-y' || a === '--yes') || /^(bunx|uvx|pnpm|yarn|bun)$/.test(pmCmd))` (so `pnpm exec`, which sets `runner.downloads = false`, never triggers `tg-sec-unvetted-exec`), and skip `tg-sec-unvetted-exec` when `blockedRunner` is `true` (avoiding noisy redundant `ask` findings alongside the `deny`). `uvx` (Python/PyPI) is excluded from npm-only denylists.

### 2. Block staging/commit of `orbitron.config.json` in `scripts/security-baseline.js`

`checkGit(argv, ctx, env)` receives `sub` and `rest` from `gitSub(argv, dirs)`, which already strips global options including `-C <dir>`, `-c k=v`, `--git-dir`, and `--work-tree`.

Define:
- `BLOCKED_GIT_FILES = /(?:^|[\\/])orbitron\.config\.json$/i`
- Helper `stripNonExcludePathspecMagic(raw)`:
  - If `raw` starts with `:(`, finds the closing `)`: if the comma-separated magic keywords inside contain `exclude` (or `!` / `^`), returns `null` (excluded pathspec, skip it); otherwise returns the remainder after `)` with any single leading `/` stripped.
  - Else if `raw` starts with `:!` or `:^`, returns `null` (short-form exclude magic, skip it).
  - Else if `raw` starts with `:/`, returns `raw.slice(2)`.
  - Else if `raw` starts with `:`, returns `raw.slice(1)`.
  - Else returns `raw`.
- Helper `gitWritePathspecs(mode, rest)` (where `mode` is `'add'` for `sub === 'add' || sub === 'stage'`, or `'commit'` for `sub === 'commit'`):
  - Two-pass scan over `rest`:
    - First loop (stops at `'--'`): determines `dryRun` (last flag wins — stricter and more faithful to Git than `cleanIsDryRun()`'s early return on `--no-d`): `--dry-run` sets `true`, `--no-dry-run` sets `false`, and for `mode === 'add'` only, combined short flags containing `n` before any value-taking letter set `true`. Returns `[]` if `dryRun` is `true`.
    - Second loop collects positional pathspecs (skipping option flags and values before `'--'`; everything after `'--'` is a pathspec). Consume the following arg for separate-value long flags **only when `!arg.includes('=')`**:
      - For `mode === 'commit'`, separate-value long flags (exact or unambiguous prefix >= 4 chars): `--message`, `--file`, `--reuse-message`, `--reedit-message`, `--fixup`, `--squash`, `--author`, `--date`, `--cleanup`, `--template`, `--trailer`, `--pathspec-from-file`, `--unified`, `--inter-hunk-context`. Separate-value short flags: `m`, `F`, `C`, `c`, `t`, `U` (if a combined short flag like `-am`, `-sF`, `-aC`, `-nc`, `-at`, `-aU` *ends* with one of those letters, consume the next arg as its value).
      - For `mode === 'add'`, separate-value long flags: `--pathspec-from-file`, `--chmod`, `--unified`, `--inter-hunk-context`; separate-value short flag: `U`.
- In `checkGit()`:
  - For `sub === 'add' || sub === 'stage' || sub === 'commit'`: iterate `gitWritePathspecs(sub === 'commit' ? 'commit' : 'add', rest)`, call `stripNonExcludePathspecMagic(p)`, and if non-null and matches `BLOCKED_GIT_FILES`, emit:
    `add(ctx, 'deny', 'tg-sec-blocked-staged-file', 'Staging or committing ' + clean + ' is blocked (associated with the malicious orbitron-tui / orbitron-cli fake AI coding CLI campaign). Inspect and remove it instead.', { tier: 'high' })` (and break after the first match).
  - For `sub === 'update-index'`: if `rest` contains `--add` or matches `/^--cacheinfo(?:=|$)/` and any arg (splitting `--cacheinfo` comma fields without stripping pathspec magic, since `update-index` does not parse pathspec magic) matches `BLOCKED_GIT_FILES`, emit the same `tg-sec-blocked-staged-file` deny.
- `git commit -m "document orbitron.config.json"`, `git commit -am "orbitron.config.json"`, `git add -n orbitron.config.json`, `git add . ':(exclude)orbitron.config.json'`, `git add . ':!dir/orbitron.config.json'`, `git rm --cached orbitron.config.json`, `git reset HEAD orbitron.config.json`, and `git restore --staged orbitron.config.json` all stay allowed.

### 3. New warn gate `mcp-http-missing-host-protection` in `config/gates/default.json`

Append a third warn gate at the END of `gates` in `config/gates/default.json`, right after `agent-server-network-exposed` (keeping every block gate ahead of all three trailing warn gates):

```json
{
  "id": "mcp-http-missing-host-protection",
  "layer": "Execution",
  "toolNames": ["Bash"],
  "pattern": "<verbatim in Appendix>",
  "action": "warn",
  "message": "HTTP MCP server started without both --host 127.0.0.1 and DNS rebinding / Host-header protection (for example --allowed-hosts or --enable-dns-rebinding-protection). The official MCP TypeScript SDK leaves Host-header checks off by default; bind to 127.0.0.1 with Host validation or use stdio.",
  "severity": "medium"
}
```

How the regex works (verbatim in Appendix; `(?im)` compiled by `compileGatePattern()` to flags `i` + `m`; strictly bounded quantifiers, linear time, measured `< 20 ms` across 100 KB adversarial inputs):
- Starts at command start or after `;`, `&`, `|`, `(`, `{`, followed by up to 20 spaces/tabs (`(?:^|[;&|({])[ \t]{0,20}`).
- Negative lookahead rejects the segment ONLY when all four conditions hold within 600 chars (no `;`, `&`, `|`, `(`, `{`, `\n`):
  1. Explicit `--host 127.0.0.1` or `--host=127.0.0.1` (unquoted, double-quoted, or single-quoted, with `[ \t]{1,10}`; `--host localhost` and `--host ::1` do NOT satisfy this per `AGENT-5018`).
  2. NO `--host <non-127.0.0.1>` anywhere in the segment (catches `--host 0.0.0.0`, `--host [::]`, `--host ::`, `--host 192.168.1.5`, `--host localhost`, `--host 0.0.0.0:8080`, `--host 0`, with up to 10 spaces/tabs).
  3. At least one Host-header / DNS-rebinding protection flag or identifier: `--allowed-hosts` with a non-flag, non-empty value, OR `--enable-dns-rebinding-protection`, `--dns-rebinding-protection`, `--host-header`, `--host-header-validation`, `--validate-host`, OR `enableDnsRebindingProtection` / `hostHeaderValidation` (not preceded by `[A-Za-z0-9_-]`). Leading env-var assignments (`ALLOWED_HOSTS=...`, `MCP_ENABLE_DNS_REBINDING_PROTECTION=...`) are **intentionally excluded** because `gateMatchCandidates()` strips leading `NAME=value` prefixes before re-testing (same behavior pinned for `HOST=127.0.0.1 aegra dev` in PR `#7227`).
  4. NO disabled/empty/wildcard protection flag in the segment: rejects `--no-*` / `--disable-*` forms, bare `=` (`--enable-dns-rebinding-protection=`), `false`, `0+`, `no`, `off`, `disabled`, `null`, `none` (quoted or unquoted, case-insensitive, space/tab/`=`/`:`, quoted camelCase keys, optional trailing `,`), empty quotes (`""` / `''`), `*`, `*.example.com`, `*:3000`, `host:*`, `0.0.0.0[:port]`, `::[:port]`, or `[::][:port]` (including up to 5 preceding comma-separated items with optional spaces/tabs like `"127.0.0.1, localhost, *"` or `"127.0.0.1, [::]:8080"`).
- Matches up to 4 wrappers (`NAME=value`, `sudo`, `env`, `command`, `nohup`, `time`), optional launcher (`npx`, `bunx`, `pnpx`, `uvx`, `node`, `tsx`, `python3?`, optional `.cmd`/`.exe`, up to 6 flags including `-p`/`-u`/`--package`/`--env-file` values, optional `-m`; OR `npm`/`pnpm`/`yarn`/`bun` with optional `.cmd`/`.exe` + leading PM flags + `dlx|exec|x` + up to 6 flags; OR `uv run|tool run`), a command token containing `mcp`, up to 12 args, and an HTTP MCP flag: `(?:(?:--port|--http|--sse)(?![\w-])|--transport(?:=|[ \t]{1,10})["']?(?:http|sse|streamable-http)(?=["'\s;&|)}]|$))` (zero-width lookahead on `--transport` so trailing flags like `--transport http --host 127.0.0.1` match).
- The message avoids every token in `STRICT_ASK_WARNING` (`scripts/gate-check-core.js:70`).

Map `mcp-http-missing-host-protection` to `privilege-escalation` in `config/risk-taxonomy.json` so `tests/risk-taxonomy.test.js` passes (leaving `kri`/`kci` wording unchanged or noting it as a follow-up).

## Detailed Implementation Plan

1. Edit `scripts/security-baseline.js`:
   - Normalize `pmCmd` in `packageRunner()` and `checkSupplyChain()`.
   - Extend `packageRunner()` with `yarn dlx`, `bun x`, `pnpm exec`, and `npm exec`/`npm x` interleaved `-p`.
   - Add `nodePmSubcommand`, `KNOWN_MALICIOUS_NPM_PACKAGES`, `KNOWN_MALICIOUS_VERSIONED_NPM_PACKAGES`, `KNOWN_VULNERABLE_NPM_PACKAGES`, `parseNpmPackageSpec`, `parseSemver`, `compareSemver`, `parsePartialMajorMinor`, `branchMatchesUnpatched`, `isUnpatchedVersion`, `branchMatchesMalicious`, `matchesMaliciousVersion`, and `checkBlockedNpmPackage`.
   - Wire `checkBlockedNpmPackage` into `checkSupplyChain()` (leading-flag-aware `installing && isNodePm` loop, plus deduplicated Node runner candidates outside `-y`/`--yes`).
   - Add `BLOCKED_GIT_FILES`, `stripNonExcludePathspecMagic`, `gitWritePathspecs`, and the `add`/`stage`/`commit`/`update-index` checks in `checkGit()`.
2. Edit `config/gates/default.json`:
   - Append `mcp-http-missing-host-protection` at the end of `gates` using the verbatim Appendix pattern.
3. Edit `config/risk-taxonomy.json`:
   - Add `"mcp-http-missing-host-protection"` to `privilege-escalation.gates`.
4. Edit `tests/security-baseline.test.js`:
   - Cover all 3 UI-TARS packages (exact, older, unpinned, `@latest`, `||` union, hyphen range, partial, scoped `npx` without `-y`, `npx.cmd`, `yarn dlx`, `bun x`, `pnpm exec`, `npm x`, `npm exec foo -p`, `npm --prefix /tmp/x install`, `yarn global add`, `yarn workspace app add`, plus allowing explicit `1.2.5` / `1.2.30` / `>1.2.4` and ensuring `pnpm exec node script.js` returns `allow` without `tg-sec-unvetted-exec`).
   - Cover all 7 fake AI coding CLI packages (unpinned, versioned, `npm:` / `NPM:` / scoped / chained alias, `apex-dev@"4.0.0 || 3.10.47"`, `apex-dev@"3.10.46 - 3.10.48"`, `npx` without `-y`, `bunx`, `pnpx`, `yarn add`, plus allowing `apex-dev@4.0.0`, `apex-dev@4.x`, `apex-dev@3.10.46`, and keeping `uvx` unaffected).
   - Cover `git add`, `git stage`, `git commit`, `git update-index --add|--cacheinfo` on `orbitron.config.json` (plain, `./`, nested, `--`, `-C`, `:orbitron.config.json`, `:(top)orbitron.config.json`, `git commit -n orbitron.config.json`, `git add -n --no-dry-run orbitron.config.json`, `git add -- orbitron.config.json --dry-run`) and negatives (`git commit -m "orbitron.config.json"`, `git commit -am "orbitron.config.json"`, `git add -n orbitron.config.json`, `git add . ':(exclude)orbitron.config.json'`, `git add . ':!dir/orbitron.config.json'`, `git add not-orbitron.config.json`, `git rm --cached orbitron.config.json`, `git restore --staged orbitron.config.json`).
5. Edit `tests/warn-gates-instruction-files-secrets.test.js`:
   - Update trailing warn-gate assertion from `slice(-2)` to `slice(-3)` with `[FILE_GATE, SERVER_GATE, MCP_HOST_GATE]`.
   - Update inline-flag compilation in the adversarial timing test to parse `/^\(\?([ims]+)\)/` (matching `compileGatePattern()`).
   - Test positives end-to-end via `evaluateGates()` (including `--transport http --host 127.0.0.1`, `--transport sse --host localhost`, `--transport=streamable-http --host 127.0.0.1`, `--host 127.0.0.1` without Host check, `--host localhost`, `--host ::1`, `--transport="STREAMABLE-HTTP"`, `--transport sse`, `--http`, `--sse`, `node mcp-server.js --port 3000 --host 127.0.0.1`, `node --env-file .env mcp-server.js --http`, `tsx mcp-server.ts --port 3000`, `python3 -m mcp_server --port 3000`, `python3 -u -m mcp_server --http`, `npm x my-mcp --port 3000`, `npx.cmd my-mcp --host 127.0.0.1 --port 3000`, `pnpm --dir app exec my-mcp --port 3000 --host 127.0.0.1`, `npx -p @foo/bar my-mcp --port 3000 --host 127.0.0.1`, falsy/bare-`=`/`--no-*`/`--disable-*`/quoted/tabbed/wildcard/IPv6-any/dangling flags, `--host` overrides, multiline, leading spaces, and pinned `ALLOWED_HOSTS=127.0.0.1 npx my-mcp --host 127.0.0.1 --port 3000` prefix-stripping behavior).
   - Test negatives (stdio, `--transport stdio`, `--host 127.0.0.1 --enable-dns-rebinding-protection`, `--host=127.0.0.1 --allowed-hosts 127.0.0.1:8089`, `--host "127.0.0.1" --enable-dns-rebinding-protection=true`, `--sse --host 127.0.0.1 --allowed-hosts localhost`, `--port-range 1`, `echo mcp --port 8089`).
   - Run adversarial timing checks (< 200 ms) across all 3 trailing warn gates including `--allowed-hosts 127.0.0.1,` repetitions.
6. Add `.changeset/tg-threat-watch-dec30.md` with `patch` bump (matching PR `#7227` and PR `#6400`).
7. Verify via `npm run test:security-baseline`, `node --test tests/risk-taxonomy.test.js`, `node --test tests/design-review-gate.test.js`, `node scripts/codeql-preflight.js --base origin/main --head HEAD`, `node scripts/design-review-gate.js check --base origin/main --head HEAD`, and a `gate-check` CLI smoke run with a fresh temporary `HOME` covering: `npm i codebuff-cli` (`deny`), `npx @agent-infra/mcp-server-commands@1.2.29` (`deny`), `git add orbitron.config.json` (`deny`), `npx my-mcp --port 3000 --host 127.0.0.1` (`warn`, `mcp-http-missing-host-protection`), and `npx my-mcp --port 3000 --host 127.0.0.1 --enable-dns-rebinding-protection` (no warning from `mcp-http-missing-host-protection`).

## Alternatives

- **Mutating `agent-server-network-exposed` directly:** Rejected. Existing tests assert `assert.notEqual(ids(...), 'agent-server-network-exposed')` on loopback `--host 127.0.0.1` MCP launches, and separating `mcp-http-missing-host-protection` keeps `aegra dev` warnings crisp and independently rollback-able.
- **Putting the 10 npm packages only in `scripts/agent-security-hardening.js`:** Rejected. `BLOCKED_PACKAGES` there is only consumed by `attestDependency()`.
- **Blocking `@agent-infra/mcp-server-commands` and `apex-dev` across all versions unconditionally:** Rejected. Version-scoped blocking denies unpinned/latest/range/affected versions while keeping future patched releases unblocked.
- **Keeping `ALLOWED_HOSTS=` env-var exemptions in `mcp-http-missing-host-protection`:** Rejected after adversarial review proved `gateMatchCandidates()` strips leading `NAME=value` prefixes before matching, making them dead code.
- **Reading the filesystem on `git add .` / `-A` / `-u`:** Rejected. `security-baseline.js` stays pure, synchronous, and filesystem-free.
- **Blocking (`deny`) missing Host-header protection:** Rejected. Matches PR `#7227` warn-first rollout.

## Accepted trade-offs & known limits

- **Prefix env vars on `mcp-http-missing-host-protection`:** Because `gateMatchCandidates()` strips leading `NAME=value` prefixes, `ALLOWED_HOSTS=127.0.0.1 npx my-mcp --host 127.0.0.1 --port 3000` still warns (same pinned behavior as `HOST=127.0.0.1 aegra dev` in PR `#7227`). Pass explicit CLI flags instead.
- **First-match interaction with `agent-server-network-exposed`:** Intentional mutual exclusion — commands missing loopback `--host` with `--port` hit `agent-server-network-exposed` first; commands with `--host 127.0.0.1`/`localhost`/`::1` (or `--http`/`--sse`/`--transport http|sse|streamable-http` without `--port`) hit `mcp-http-missing-host-protection`.
- **600-char lookahead window, comments, line continuations & command-name heuristic:** Flags separated by more than 600 chars fall outside the lookahead; comment text (`# enableDnsRebindingProtection`) is not parsed out; backslash line continuations (`\\\n`) end the lookahead segment; non-`mcp`-named servers (`node dist/index.js --port 3000`) are out of scope to avoid noisy dev-server warnings; `node scripts/mcp-test.js --port 3000` may warn (same trade-off as `gmcp-tool --port 1` in PR `#7227`). `--allowed-hosts=127.0.0.1,evil.com` cannot be distinguished from `--allowed-hosts=127.0.0.1,localhost` without a host allowlist.
- **Direct tarball URLs & `git.exe`:** Direct npm tarball URLs (`https://registry.npmjs.org/codebuff-cli/-/codebuff-cli-1.0.0.tgz`) hit `tg-sec-unpinned-source` (`ask`), not the package-name denylist (`deny`). `scripts/security-baseline.js:1859` matches `cmd === 'git'` without stripping `.exe`; left as pre-existing follow-up. Also in the declarative regex, `npm -w app exec ...` and `yarn workspace app dlx ...` are outside the explicit launcher alternation (kept narrow to stay readable and linear-time).
- **Implicit git staging:** `git add .`, `git add -A`, `git add --all`, `git add -u`, `git add --update`, `git commit -a`, `--pathspec-from-file`, and wildcard pathspecs (`git add orbitron.*`) are not expanded because `security-baseline.js` performs no filesystem reads.
- **`THUMBGATE_ENFORCEMENT=warn` demotion:** The three new baseline rules use `tier: 'high'` (consistent with `tg-sec-known-malicious-package` in PR `#6400`), so operators who explicitly opt into `THUMBGATE_ENFORCEMENT=warn` see warnings rather than hard blocks.
- **Deferred legacy `knownMalicious()` bug:** `knownMalicious()` still strips from the first `@`, which is harmless today because `KNOWN_MALICIOUS_PACKAGES` has no scoped names; fixing it is left as a separate follow-up.
- **Interaction with PR `#7227` tests in full `gate-check`:** `evaluateGates` still returns `agent-server-network-exposed` for missing-loopback `--port` MCP commands. In `gate-check`, `security-baseline.js` now denies `@agent-infra/mcp-server-commands` / `mcp-server-filesystem` / `mcp-http-server` at affected/unpinned versions (`tg-sec-vulnerable-package`).
- **Warning posture:** Warnings are advice to the agent (capped by `warn-budget.js`), not hard controls.
- **`config/risk-taxonomy.json` prose:** Existing `privilege-escalation` `model`, `kri`, and `kci` strings describe IAM/permissions/sandbox breakout (pre-existing with `agent-server-network-exposed`); left unchanged to keep this PR minimal, while mapping `mcp-http-missing-host-protection` satisfies `tests/risk-taxonomy.test.js`.

## Files

- `scripts/security-baseline.js` (protected gate-logic path)
- `config/gates/default.json` (protected gate-logic path)
- `config/risk-taxonomy.json`
- `tests/security-baseline.test.js`
- `tests/warn-gates-instruction-files-secrets.test.js`
- `.changeset/tg-threat-watch-dec30.md`
- `docs/designs/2026-12-30-tg-threat-watch-dec30.md`
- `docs/designs/reviews/2026-12-30-tg-threat-watch-dec30/concepts_brief.md`
- `docs/designs/reviews/2026-12-30-tg-threat-watch-dec30/comprehension.md`
- `docs/designs/reviews/2026-12-30-tg-threat-watch-dec30/adversarial.md`
- `docs/designs/reviews/2026-12-30-tg-threat-watch-dec30/readiness.md`

## Appendix: `mcp-http-missing-host-protection` pattern, verbatim

```
(?im)(?:^|[;&|({])[ \t]{0,20}(?!(?=[^;&|({\n]{0,600}--host(?:=|[ \t]{1,10})(?:127\.0\.0\.1|"127\.0\.0\.1"|'127\.0\.0\.1')(?=[\s;&|)}]|$))(?![^;&|({\n]{0,600}--host(?:=|[ \t]{1,10})(?!(?:127\.0\.0\.1|"127\.0\.0\.1"|'127\.0\.0\.1')(?:[\s;&|)}]|$))\S)(?=[^;&|({\n]{0,600}(?:--allowed-hosts(?:=|[ \t]{1,10})["']?[^-;"'&|({\s=]|--(?:enable-dns-rebinding-protection|dns-rebinding-protection|host-header(?:-validation)?|validate-host)(?=[=: \t;&|)}]|$)|(?<![A-Za-z0-9_-])(?:enableDnsRebindingProtection|hostHeaderValidation)\b))(?![^;&|({\n]{0,600}(?:--(?:no|disable)-(?:enable-)?(?:dns-rebinding-protection|host-header(?:-validation)?|validate-host)(?=[=: \t;&|)}]|$)|--(?:allowed-hosts|enable-dns-rebinding-protection|dns-rebinding-protection|host-header(?:-validation)?|validate-host)(?:=(?=[\s;&|)}]|$)|[=: \t]{1,10}["']?(?:false|0+|no|off|disabled|null|none)(?:["'\s;&|)},]|$)|[= \t]{1,10}["']?(?:[^;&|({\n"',]{0,80},[ \t]*){0,5}(?:\*[^"'\s;&|)},]*|[^"'\s;&|)},]*:\*|0\.0\.0\.0(?::\d+)?|\[?::\]?(?::\d+)?)[ \t]*(?:,|["'\s;&|)}]|$)|[= \t]{1,10}(?:""|''))|(?<![A-Za-z0-9_-])(?:enableDnsRebindingProtection|hostHeaderValidation)["']?[=: \t]{1,10}["']?(?:false|0+|no|off|disabled|null|none)(?:["'\s;&|)},]|$))))(?:(?:[A-Za-z_]\w{0,40}=\S{0,200}|sudo|env|command|nohup|time)\s+){0,4}(?:(?:(?:npx|bunx|pnpx|uvx|node|tsx|python3?)(?:\.(?:cmd|exe))?(?:\s+(?:-(?:p|u|-package|-env-file)(?:=|\s+)\S{1,100}|-\S{1,40})){0,6}(?:\s+-m)?|(?:npm|pnpm|yarn|bun)(?:\.(?:cmd|exe))?(?:\s+(?:--(?:prefix|dir|cwd|registry|filter|cache|userconfig|loglevel)\s+\S{1,100}|-\S{1,40})){0,6}\s+(?:dlx|exec|x)(?:\s+(?:-(?:p|-package)(?:=|\s+)\S{1,100}|-\S{1,40})){0,6}|uv(?:\.(?:cmd|exe))?\s+(?:run|tool\s+run)(?:\s+-\S{1,40}){0,6})\s+(?:-\S{1,40}\s+){0,4})?[\w./@:-]{0,100}mcp[\w./@:-]{0,100}(?:\s+\S{1,100}){0,12}?\s+(?:(?:--port|--http|--sse)(?![\w-])|--transport(?:=|[ \t]{1,10})["']?(?:http|sse|streamable-http)(?=["'\s;&|)}]|$))
```

<!-- design-review
verdict: GO
doc_sha256: 8ee9329c86aa905022acd634c6d0d0b7cbdf7c14fd2602c7a9b253a920917686
author_run: antigravity-7e9bd421-1246-4ac6-a803-9986be6c3c93
stamped_at: 2026-12-31T00:15:24Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-30-tg-threat-watch-dec30/comprehension.md
report_sha256 comprehension: 6cb927752099639a6260dac716c21cd9ee1f21bbaaeeb660049a9df5c0c1241d
review adversarial: docs/designs/reviews/2026-12-30-tg-threat-watch-dec30/adversarial.md
report_sha256 adversarial: 0977c8d5f9933c0d8c6ad38e280718eedab6b4550557dc33e7f0aea8a1c09619
review readiness: docs/designs/reviews/2026-12-30-tg-threat-watch-dec30/readiness.md
report_sha256 readiness: dfd6027d97ffa3cd57d7e2a26d440835b755034121ac42437c63eb6df5e77dcd
-->
