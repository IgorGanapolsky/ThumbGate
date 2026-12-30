# Add UI-TARS / fake-CLI denylists, HTTP MCP Host-header check, and orbitron.config.json git block

## Problem

Four concrete Dec 30 2026 threat-watch gaps (Linear `AGENT-5018`) remain uncovered on `main` (`123793a`):

1. **Unpatched ByteDance UI-TARS npm packages (`CVE-2026-81735`, CVSS 10.0; `GHSA-h392-jwjc-v348`, CVSS 9.6):** `mcp-http-server@1.2.4`, `@agent-infra/mcp-server-commands@1.2.29`, and `@agent-infra/mcp-server-filesystem@1.2.29` are published with wildcard interface binding and no `Host`-header validation. Fixes merged upstream were not republished to npm before archival. Installing or executing these via `npm`/`pnpm`/`yarn`/`bun` or `npx`/`pnpx`/`bunx`/`npm exec`/`pnpm dlx` is not denied by `scripts/security-baseline.js`.
2. **Fake AI coding CLI npm packages:** `codebuff-cli`, `orbitron-tui`, `orbitron-cli`, `agent-free`, `prime-coding-agent`, `replit-agent`, and `apex-dev@3.10.47` (still live) impersonate coding assistants to harvest local credentials and API keys. None are in `KNOWN_MALICIOUS_PACKAGES`, and the existing `knownMalicious()` helper strips from the first `@`, which also breaks scoped package names like `@agent-infra/...`.
3. **HTTP MCP servers missing explicit `--host 127.0.0.1` and DNS rebinding / `Host`-header protection:** PR `#7227` (`AGENT-4926`) added `agent-server-network-exposed` to warn when an MCP server with `--port` or `aegra dev` lacks `--host 127.0.0.1`, `--host localhost`, or `--host ::1`. Two gaps remain:
   - An HTTP MCP server launched with `--host localhost`, `--host ::1`, or even `--host 127.0.0.1` without DNS rebinding / `Host`-header validation stays silent (the official MCP TypeScript SDK leaves `Host`-header protection off by default).
   - HTTP MCP servers launched with `--http`, `--sse`, or `--transport http|sse|streamable-http` (without `--port`) are not flagged at all.
4. **Staging or committing `orbitron.config.json`:** Associated with the `orbitron-tui` / `orbitron-cli` campaign, `git add orbitron.config.json` (and explicit `git commit` pathspecs) are currently allowed by `checkGit()` in `scripts/security-baseline.js`.

## Proposed design

### 1. Package parsing and denylists in `scripts/security-baseline.js`

Add small, pure, zero-dependency helpers beside `KNOWN_MALICIOUS_PACKAGES` and `knownMalicious()`:

- `parseNpmPackageSpec(raw)`:
  - Trims whitespace and strips a leading `npm:` protocol (or `<alias>@npm:` prefix, so `alias@npm:codebuff-cli` resolves to `codebuff-cli`).
  - Lowercases the name. For scoped specs starting with `@`, splits at the first `@` after `/` (so `@agent-infra/mcp-server-commands@1.2.29` yields `{ name: '@agent-infra/mcp-server-commands', version: '1.2.29' }`). For unscoped specs, splits at the first `@` (ignoring PyPI operators handled by the existing `knownMalicious()`).
- `compareSemver(a, b)`:
  - Compares numeric `major.minor.patch` triples parsed from `a` and `b` after stripping leading `v` or `=` (and treating prerelease suffixes like `1.2.29-beta.1` as less than `1.2.29`). Returns `null` when either side is not a numeric semver triple.
- `isUnpatchedVersion(specVersion, maxVersion)`:
  - Returns `true` when `specVersion` is missing (`null`), empty, `latest`, `next`, `*`, `x`, or an unparseable non-semver dist-tag (fail closed for unpatched packages).
  - Otherwise parses leading range operator (`<=`, `>=`, `<`, `>`, `^`, `~`, `=`), strips optional `v`, and compares the version triple against `maxVersion` using `compareSemver(base, maxVersion)`:
    - `op === '>'`: returns `cmp < 0` (so `>1.2.4` is allowed; `>1.2.3` is denied).
    - `op === '>='`: returns `cmp <= 0` (so `>=1.2.5` is allowed; `>=1.2.4` is denied).
    - `op === '<'` or `op === '<='`: returns `true` (covers versions `<= maxVersion`).
    - `op === ''`, `'='`, `'^'`, `'~'`: returns `cmp <= 0` (so `1.2.5`, `1.2.30`, `^1.3.0` are allowed; `1.2.4`, `1.2.29-beta.1`, `^1.2.4`, `~1.2.29` are denied).
- `matchesMaliciousVersion(specVersion, blockedVersion)`:
  - Returns `true` when `specVersion` is missing (`null`), empty, `latest`, `next`, `*`, `x`, or an unparseable non-semver dist-tag.
  - Otherwise parses leading range operator (`<=`, `>=`, `<`, `>`, `^`, `~`, `=`), strips optional `v`, and compares against `blockedVersion` (`3.10.47`, `major = 3`, `minor = 10`, `patch = 47`):
    - `''` or `'='`: returns `cmp === 0` (exact match, prerelease-sensitive).
    - `'^'`: returns `cmp <= 0` and same `major` (for `major > 0`) or same `major === 0 && minor` (for `0.x`) or `cmp === 0` (for `0.0.x`).
    - `'~'`: returns `cmp <= 0` and same `major` and `minor`.
    - `'<'`: returns `cmp > 0`.
    - `'<='`: returns `cmp >= 0`.
    - `'>'`: returns `cmp < 0`.
    - `'>='`: returns `cmp <= 0`.
  - Explicit non-matching versions such as `1.0.0`, `3.10.46`, `3.10.48`, `4.0.0`, or `^4.0.0` return `false`.

Constants:
- `KNOWN_MALICIOUS_NPM_PACKAGES`: `new Set(['codebuff-cli', 'orbitron-tui', 'orbitron-cli', 'agent-free', 'prime-coding-agent', 'replit-agent'])` — always denied regardless of version on npm/pnpm/yarn/bun installs and Node package runners.
- `KNOWN_MALICIOUS_VERSIONED_NPM_PACKAGES`: `{ 'apex-dev': { version: '3.10.47', reason: 'malicious fake AI coding CLI npm package (apex-dev@3.10.47, still live)' } }` — denied with rule `tg-sec-known-malicious-package` (`decision: 'deny'`, `tier: 'high'`).
- `KNOWN_VULNERABLE_NPM_PACKAGES`:
  - `'mcp-http-server': { maxVersion: '1.2.4', advisory: 'CVE-2026-81735 (CVSS 10.0) / GHSA-h392-jwjc-v348 (CVSS 9.6)' }`
  - `'@agent-infra/mcp-server-commands': { maxVersion: '1.2.29', advisory: 'CVE-2026-81735 (CVSS 10.0) / GHSA-h392-jwjc-v348 (CVSS 9.6)' }`
  - `'@agent-infra/mcp-server-filesystem': { maxVersion: '1.2.29', advisory: 'CVE-2026-81735 (CVSS 10.0) / GHSA-h392-jwjc-v348 (CVSS 9.6)' }`
  — denied with rule `tg-sec-vulnerable-package` (`decision: 'deny'`, `tier: 'high'`), noting to use stdio or an isolated patched release instead.

Helper `checkBlockedNpmPackage(raw, ctx)`:
- Checks `KNOWN_MALICIOUS_NPM_PACKAGES`, `KNOWN_MALICIOUS_VERSIONED_NPM_PACKAGES`, and `KNOWN_VULNERABLE_NPM_PACKAGES` using `parseNpmPackageSpec(raw)`.
- Called in `checkSupplyChain()` in TWO places:
  1. Inside `if (installing)` when `isNodePm` is true (before `knownMalicious(p)` and `typosquatOf(p)`). Also skip `typosquatOf` when `checkBlockedNpmPackage` fires so only the `deny` finding is added.
  2. Inside the package-runner block (`if (commandIndex > 0 && /^(npx|pnpx|bunx|npm|pnpm)$/.test(cmd))`), **outside** the `-y` / `--yes` check, over all `candidates = [...packages, argv[commandIndex] || ''].filter(Boolean)`. That blocks `npx codebuff-cli`, `npx mcp-http-server@1.2.4`, `npx @agent-infra/mcp-server-commands`, `npx -p @agent-infra/mcp-server-filesystem@1.2.29 mcp`, `pnpx orbitron-cli`, `npm exec replit-agent`, `npm exec --package=apex-dev@3.10.47 -- run`, and `bunx agent-free` even without `-y`. Note: `uvx` is Python/PyPI and is excluded from npm-only denylist checks so PyPI packages are unaffected.

Note on `checkSupplyChain` existing behavior:
- Existing `KNOWN_MALICIOUS_PACKAGES`, `knownMalicious()`, `typosquatOf()`, and `tg-sec-unvetted-exec` remain untouched.

### 2. Block staging/commit of `orbitron.config.json` in `scripts/security-baseline.js`

Inside `checkGit(argv, ctx, env)`:
- Define `BLOCKED_GIT_FILES = /(?:^|[\\/])orbitron\.config\.json$/i`.
- Add helper `gitWritePathspecs(sub, rest)`:
  - Returns `[]` if `rest.includes('--dry-run')` or (`sub === 'add'` && `splitFlags(rest).includes('-n')`). (In `git commit`, `-n` means `--no-verify`, not `--dry-run`, so it must NOT suppress pathspec scanning.)
  - Defines value-taking flags for `sub === 'commit'` (`-m`, `--message`, `-F`, `--file`, `-C`, `--reuse-message`, `-c`, `--reedit-message`, `--fixup`, `--squash`, `--author`, `--date`, `--cleanup`, `--template`, `-t`, `--trailer`, `--pathspec-from-file`) and `sub === 'add'` (`--pathspec-from-file`, `--chmod`).
  - Scans `rest` left-to-right; after `--`, every remaining arg is a pathspec. Before `--`, skips flags and the next arg of any separate-value flag (not containing `=`).
  - Strips optional git pathspec magic prefix (`/^:(?:\([^)]*\))?\/?/`) before matching `BLOCKED_GIT_FILES`.
- When `sub === 'add' || sub === 'commit'`, if any pathspec matches `BLOCKED_GIT_FILES`, emit:
  - `add(ctx, 'deny', 'tg-sec-blocked-staged-file', 'Staging or committing ' + hit + ' is blocked (associated with the malicious orbitron-tui / orbitron-cli fake AI coding CLI campaign). Inspect and remove it instead.', { tier: 'high' })`.
- `git commit -m "document orbitron.config.json"` does NOT match because `-m` consumes the message. `git rm --cached orbitron.config.json`, `git reset HEAD orbitron.config.json`, and `git restore --staged orbitron.config.json` stay allowed.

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

How the regex works (bounded quantifiers only, linear time):
- Starts at command start or after `;`, `&`, `|`, `(`, `{` and at most 20 spaces/tabs.
- Negative lookahead rejects the segment ONLY when all three hold within 300 chars (no `;`, `&`, `|`, `(`, `{`, `\n`):
  1. Explicit `--host 127.0.0.1` or `--host=127.0.0.1` (optional quotes; `--host localhost` and `--host ::1` do NOT satisfy this per `AGENT-5018`).
  2. No `--host 0.0.0.0` or `--host ::` override in the same segment.
  3. At least one enabled DNS rebinding / `Host`-header protection indicator in the same segment: `--allowed-hosts`, `--enable-dns-rebinding-protection`, `--dns-rebinding-protection`, `--host-header`, `--host-header-validation`, `--validate-host` (not set to `false`, `0`, empty quotes, or `*`), `ALLOWED_HOSTS=`, `MCP_ALLOWED_HOSTS=`, `MCP_ENABLE_DNS_REBINDING_PROTECTION=` (not set to `false`, `0`, empty quotes, or `*`), or `enableDnsRebindingProtection` / `hostHeaderValidation` (not set to `false` or `0`).
- Matches up to 4 wrappers (`NAME=value`, `sudo`, `env`, `command`, `nohup`, `time`), optional launcher (`npx`, `bunx`, `pnpx`, `uvx`, `node`, `pnpm dlx`, `pnpm exec`, `yarn dlx`, `npm exec`, `bun x`, `uv run`, `uv tool run`, up to 4 flags), a command word containing `mcp`, up to 8 args, and an HTTP MCP flag: `--port`, `--http`, `--sse`, or `--transport(=|\s{1,3})(?:http|sse|streamable-http)`.
- The message avoids every word that triggers `strictWarningsAsk` in `scripts/gate-check-core.js` (`destructive_delete`, `data_loss`, `data-loss`, `secret`, `high_risk_action`, `warehouse-catalog-delete`, `db-raw-sql-no-migration`).

Map `mcp-http-missing-host-protection` to `privilege-escalation` in `config/risk-taxonomy.json` so `tests/risk-taxonomy.test.js` passes.

## Detailed Implementation Plan

1. Edit `scripts/security-baseline.js`:
   - Add `KNOWN_MALICIOUS_NPM_PACKAGES`, `KNOWN_MALICIOUS_VERSIONED_NPM_PACKAGES`, `KNOWN_VULNERABLE_NPM_PACKAGES`, `parseNpmPackageSpec`, `parseSemver`, `compareSemver`, `isUnpatchedVersion`, `matchesMaliciousVersion`, and `checkBlockedNpmPackage`.
   - Call `checkBlockedNpmPackage` in `checkSupplyChain` for `if (installing && isNodePm)` and for all Node package-runner candidates (regardless of `-y`/`--yes`).
   - Add `BLOCKED_GIT_FILES`, `gitWritePathspecs`, and the `add`/`commit` check in `checkGit`.
2. Edit `config/gates/default.json`:
   - Append `mcp-http-missing-host-protection` at the end of `gates`.
3. Edit `config/risk-taxonomy.json`:
   - Add `"mcp-http-missing-host-protection"` to the `privilege-escalation` risk's `gates` array.
4. Edit `tests/security-baseline.test.js`:
   - Test all 3 UI-TARS packages (exact version, older version, unpinned, `@latest`, range, scoped `npx` without `-y`, `pnpm dlx`, `npm exec --package=...`, plus allowing explicit higher versions like `1.2.5` / `1.2.30`).
   - Test all 7 fake AI coding CLI packages (unpinned, versioned, `npm:` alias, `npx` without `-y`, `bunx`, `pnpx`, `yarn add`, plus allowing `apex-dev@4.0.0` / `apex-dev@3.10.46` and ensuring `uvx` isn't broken).
   - Test `git add` / `git commit` blocking of `orbitron.config.json` (plain, `./`, nested path, `--`, `-C`, pathspec magic `:orbitron.config.json`, `:(top)orbitron.config.json`, `commit -n orbitron.config.json`) and non-blocking negatives (`git commit -m "remove orbitron.config.json"`, `git add -n orbitron.config.json`, `git add not-orbitron.config.json`, `git rm --cached orbitron.config.json`, `git restore --staged orbitron.config.json`).
5. Edit `tests/warn-gates-instruction-files-secrets.test.js`:
   - Update trailing warn-gate assertion from `slice(-2)` to `slice(-3)` with `[FILE_GATE, SERVER_GATE, MCP_HOST_GATE]`.
   - Add positive tests for `mcp-http-missing-host-protection` (`--host 127.0.0.1` without Host check, `--host localhost`, `--host ::1`, `--transport streamable-http`, `--transport sse`, `--http`, `--sse`, `node mcp-server.js --port 3000 --host 127.0.0.1`, `--enable-dns-rebinding-protection=false`, `--allowed-hosts=*`, `MCP_ENABLE_DNS_REBINDING_PROTECTION=0`, `--host 127.0.0.1 --host 0.0.0.0 --enable-dns-rebinding-protection`).
   - Add negative tests (stdio, `--transport stdio`, `--host 127.0.0.1 --enable-dns-rebinding-protection`, `--host=127.0.0.1 --allowed-hosts 127.0.0.1:8089`, `--sse --host 127.0.0.1 --allowed-hosts localhost`, `--port-range 1`, `echo mcp --port 8089`).
   - Run adversarial timing checks (< 200 ms) across all 3 trailing warn gates.
6. Add `.changeset/tg-threat-watch-dec30.md` (minor/patch — `patch` matches PR `#7227` and `#6400`).
7. Verify with `npm run test:security-baseline`, `node --test tests/risk-taxonomy.test.js`, `node --test tests/design-review-gate.test.js`, `node scripts/codeql-preflight.js --base origin/main --head HEAD`, `node scripts/design-review-gate.js check --base origin/main --head HEAD`, and live CLI smoke via `node bin/cli.js gate-check` with a fresh temporary `HOME`.

## Alternatives

- **Mutating `agent-server-network-exposed` directly:** Rejected. Existing tests assert `assert.notEqual(ids(...), 'agent-server-network-exposed')` on loopback `--host 127.0.0.1` MCP launches, and combining `aegra dev` with MCP DNS rebinding checks makes the warning text noisier and harder to roll back independently.
- **Putting the 10 npm packages only in `scripts/agent-security-hardening.js`:** Rejected. `BLOCKED_PACKAGES` there is only consumed by `attestDependency()` (not invoked by `gate-check` or `evaluateSecurityBaseline`).
- **Blocking `@agent-infra/mcp-server-commands` and `apex-dev` unconditionally across all versions:** Rejected. `AGENT-5018` specifically pins `mcp-http-server@1.2.4`, `@agent-infra/mcp-server-commands@1.2.29`, `@agent-infra/mcp-server-filesystem@1.2.29`, and `apex-dev@3.10.47`; version-scoped blocking denies unpinned/latest/affected versions while leaving future patched releases unblocked.
- **Reading the filesystem on `git add .` / `git add -A`:** Rejected. `security-baseline.js` stays pure, synchronous, and filesystem-free during command evaluation.
- **Blocking (`deny`) missing Host-header protection:** Rejected. Matches `AGENT-4926` / PR `#7227` warn-first rollout for server-launch flags to avoid breaking local development workflows without noise data.

## Accepted trade-offs & known limits

- `git add .`, `git add -A`, and `git commit -a` are not blocked when an untracked or modified `orbitron.config.json` exists in the repo (no filesystem access in `security-baseline.js`).
- `git add` / `git commit` checks match basename `orbitron.config.json` case-insensitively on explicit pathspecs; wildcards like `git add orbitron.*` are not expanded.
- `mcp-http-missing-host-protection` inspects only command text within one segment (cannot inspect config files or runtime SDK options). An MCP server launched by a command name without `mcp` (for example `node dist/index.js --port 3000`) is outside the pattern's scope to avoid warning on unrelated HTTP servers.
- Unpinned `npm` specs referencing a hypothetical patched release without specifying the version remain denied for the 3 UI-TARS packages and `apex-dev` because npm resolves unpinned installs to the affected version while unpatched/live.
- Note on interaction with PR `#7227` tests: `evaluateGates` (declarative layer) still returns `agent-server-network-exposed` for missing-loopback `--port` MCP commands and `mcp-http-missing-host-protection` when `--host 127.0.0.1` is set without Host-header protection. In the full `gate-check` CLI path, `security-baseline.js` runs alongside declarative gates, so invoking `npx @agent-infra/mcp-server-commands ...` now returns `deny` (`tg-sec-vulnerable-package`) rather than only `warn`.
- Like PR `#7227`, warning messages are advice to the agent (subject to `warn-budget.js` capping), not hard controls.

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
(?:^|[;&|({][ \t]{0,20})(?!(?=[^;&|({\n]{0,300}--host(?:=|\s{1,3})["']?127\.0\.0\.1(?=[\s;&|)}"']|$))(?![^;&|({\n]{0,300}--host(?:=|\s{1,3})["']?(?:0\.0\.0\.0|\[?::\]?)(?=[\s;&|)}"']|$))(?=[^;&|({\n]{0,300}(?:--(?:allowed-hosts|enable-dns-rebinding-protection|dns-rebinding-protection|host-header(?:-validation)?|validate-host)(?=[=\s;&|)}]|$)(?![= ]{1,3}(?:false|0|["']{2}|["']?\*)(?:["'\s;&|)}]|$))|\b(?:ALLOWED_HOSTS|MCP_ALLOWED_HOSTS|MCP_ENABLE_DNS_REBINDING_PROTECTION)=(?!(?:false|0|["']{2}|["']?\*)(?:["'\s;&|)}]|$))|\b(?:enableDnsRebindingProtection|hostHeaderValidation)\b(?![=: ]{1,3}(?:false|0)\b))))(?:(?:[A-Za-z_]\w{0,40}=\S{0,200}|sudo|env|command|nohup|time)\s+){0,4}(?:(?:npx|bunx|pnpx|uvx|node|pnpm\s+(?:dlx|exec)|yarn\s+dlx|npm\s+exec|bun\s+x|uv\s+(?:run|tool\s+run))\s+(?:-\S{1,40}\s+){0,4})?[\w./@:-]{0,100}mcp[\w./@:-]{0,100}(?:\s+\S{1,100}){0,8}?\s+(?:--port|--http|--sse|--transport(?:=|\s{1,3})(?:http|sse|streamable-http))(?![\w-])
```
