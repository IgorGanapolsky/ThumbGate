# Concepts Brief: TG-Threat-Watch-Dec30 (AGENT-5018)

## Context
Linear issue `AGENT-5018` (`[TG-Threat-Watch-Dec30] Add UI-TARS/fake-CLI denylists & MCP Host-header check`) requests four concrete security-rule additions in `IgorGanapolsky/ThumbGate` (PR-only, `$0` extra spend), building on `AGENT-4926` / PR `#7227` (`agent-server-network-exposed` warning) and PR `#6400` (`TG-SEC-07` supply-chain checks in `scripts/security-baseline.js`).

## Scope (all 4 items)
1. Denylist the 3 unpatched ByteDance UI-TARS npm packages (`CVE-2026-81735`, CVSS 10.0; `GHSA-h392-jwjc-v348`, CVSS 9.6):
   - `mcp-http-server@1.2.4`
   - `@agent-infra/mcp-server-commands@1.2.29`
   - `@agent-infra/mcp-server-filesystem@1.2.29`
2. Denylist the 7 fake AI coding CLI npm packages:
   - `codebuff-cli`
   - `orbitron-tui`
   - `orbitron-cli`
   - `agent-free`
   - `prime-coding-agent`
   - `replit-agent`
   - `apex-dev@3.10.47` (still live)
3. Extend `[TG-Threat-Watch-Dec28]` HTTP MCP checks (building on `AGENT-4926` / `agent-server-network-exposed`):
   - Warn when an HTTP MCP server is launched without both explicit `--host 127.0.0.1` and DNS rebinding / `Host`-header protection (official MCP TypeScript SDK leaves it off by default).
4. Block staging/commit of `orbitron.config.json` via `git add` (and explicit `git commit` pathspecs).

## Autonomous Design Assumptions (recorded because no interactive human is in the loop)
- **Version scoping for unpatched UI-TARS & `apex-dev@3.10.47`:** Unpinned (`pkg`), `latest`, `next`, `*`, and ranges/versions covering the affected release are denied, while explicitly higher versions (for example `mcp-http-server@1.2.5`, `@agent-infra/mcp-server-commands@1.2.30`, `apex-dev@4.0.0`) remain allowed so future patched releases are not falsely blocked.
- **Unscoped + scoped parsing:** Existing `knownMalicious()` strips from the first `@`, turning `@agent-infra/mcp-server-commands@1.2.29` into `""`. Add `parseNpmPackageSpec()` to split scoped packages at the `@` after `/` and support `npm:` aliases.
- **Package runner coverage without `-y`:** Check runner candidates (`npx`, `pnpx`, `bunx`, `npm exec`, `npm x`, `pnpm dlx`) against the denylist even when `-y` / `--yes` is absent, because `npx @agent-infra/mcp-server-commands` and `npx codebuff-cli` install/run the bad package regardless.
- **Separate warn gate vs mutating `agent-server-network-exposed`:** Appending `mcp-http-missing-host-protection` after `agent-server-network-exposed` preserves `aegra dev --host 127.0.0.1` behavior, keeps `SERVER_GATE` assertions intact, avoids shadowing any block gate, and maps cleanly to `privilege-escalation` in `config/risk-taxonomy.json`.
- **Rule posture:** Denylisted packages and `orbitron.config.json` staging/commit are `deny` (`tier: 'high'`) in `scripts/security-baseline.js`. Missing `--host 127.0.0.1` + DNS rebinding / `Host`-header protection is `warn` (`severity: 'medium'`) in `config/gates/default.json` to match `AGENT-4926`.
- **No filesystem reads during evaluation:** `git add .` / `git add -A` cannot detect an untracked `orbitron.config.json` without reading the repository tree; accepted limit, documented explicitly.
- **No changes to `scripts/agent-security-hardening.js`:** Only `tests/agent-security.test.js` imports it; enforcement on every PreToolUse command lives in `scripts/security-baseline.js` and `config/gates/default.json`.
