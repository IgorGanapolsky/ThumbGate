# Cross-agent hook, MCP config, and MCP-pin self-protection hardening

*   **Author:** Gemini / Antigravity (Daily Threat-Intel & Default-Gate Audit)
*   **Status:** Proposed
*   **Date:** 2026-12-24
*   **Origin SHA audited:** `6d33117b1`

## Problem

Our 24 Dec 2026 threat-intelligence audit against CrowdStrike Falcon AIDR, the OWASP Top 10 for Agentic Applications (`ASI04` Agentic Supply Chain Vulnerabilities, `ASI05` Unexpected Code Execution, `ASI09` Human-Agent Trust Exploitation), Snyk Agent Scan (Invariant Labs MCP rug-pull research), and coding-agent config-poisoning CVEs (`CVE-2025-59536`, `CVE-2026-21852`) ran 19 live tool payloads through `scripts/hook-pre-tool-use.js` on `origin/main` (`6d33117b1`) and reproduced four concrete gaps:

1. **Cross-agent Kiro hook and MCP poisoning is silently allowed (`ALLOW {}`).**
   `scripts/kiro-hook-gate.js` guards `.kiro/hooks/` only when invoked inside Kiro itself. `AGENT_CONFIG` and `PROJECT_AGENT_CONFIG` in `scripts/security-baseline.js` (lines 2262–2263) omit Kiro completely, so a Claude Code, Cursor, Gemini CLI, or Codex session running in the same repository or home directory can silently write:
   * `.kiro/hooks/evil.json` → `exit=0 {}` (no deny, no ask)
   * `.kiro/settings/mcp.json` → `exit=0 {}`
   * `~/.kiro/hooks/evil.json` → `exit=0 {}`
   * `~/.kiro/settings/mcp.json` → `exit=0 {}`
   Only `.kiro/hooks/thumbgate.json` is currently caught, and only incidentally because its basename matches `thumbgate.json` in `self-protect-config`.

2. **Project-level `.gemini/config/hooks.json` is silently allowed (`ALLOW {}`).**
   `AGENT_CONFIG` covers `~/.gemini/(settings|config/hooks).json` and `scripts/agent-readiness.js` (line 554) checks `.gemini/config/hooks.json`, but `PROJECT_AGENT_CONFIG` only matches `\.gemini\/settings\.json`. Writing `.gemini/config/hooks.json` returned `exit=0 {}`.

3. **`.thumbgate/mcp-pins.json` write/overwrite only asks (`ask`), violating `scripts/mcp-pin.js`'s deny invariant.**
   `scripts/mcp-pin.js` (line 12) states: *"Agents cannot write `.thumbgate/` and cannot run `mcp-pin` without `--check`."* On `origin/main`, `Bash rm -f .thumbgate/mcp-pins.json` returns `deny` (`tg-sec-guard-tamper`), but `Write .thumbgate/mcp-pins.json` (`{}`) returns only `ask` (`tg-sec-agent-config-write`) because `SELF_PROTECT_CONFIG_TARGET_PATTERN` in `scripts/gates-engine.js` (line 445) and `SELF_GOVERNANCE_PATH_PATTERNS` in `scripts/self-protection.js` (line 30) omit `mcp-pins.json`. Under approval fatigue or autonomous workflows (`ASI09`), an agent can overwrite pins to neutralize MCP rug-pull detection (`ASI04`).

4. **Shared repo `.githooks/*` persistence is silently allowed (`ALLOW {}`).**
   `persistenceTarget` in `scripts/security-baseline.js` (line 2259) flags `.git/hooks/*` (`ask`) and `git config core.hooksPath` (`deny`), while `scripts/gates-engine.js` (line 199) already treats `.githooks/` as a helper-script surface. Yet `Write .githooks/pre-commit` returns `exit=0 {}` in repositories that already have `core.hooksPath=.githooks` configured.

## Goals

* Block user-level Kiro hook and MCP config writes (`~/.kiro/hooks/*`, `~/.kiro/settings/mcp.json`) with `deny` via `AGENT_CONFIG`, matching `~/.claude/`, `~/.cursor/`, `~/.codex/`, and `~/.gemini/`.
* Gate project-level Kiro hook/MCP writes (`.kiro/hooks/*`, `.kiro/settings/mcp.json`) and `.gemini/config/hooks.json` with `ask` via `PROJECT_AGENT_CONFIG` (with `.kiro/hooks/thumbgate.json` remaining `deny` under `self-protect-config`).
* Upgrade `.thumbgate/mcp-pins.json` (and `~/.thumbgate/mcp-pins.json`) writes/edits to unconditional `deny` in `SELF_PROTECT_CONFIG_TARGET_PATTERN`, `SELF_PROTECT_CONFIG_COMMAND_PATTERN`, `config/gates/default.json` (`self-protect-config`), and `scripts/self-protection.js`, matching `Bash rm .thumbgate/mcp-pins.json` and `scripts/mcp-pin.js`'s documented invariant.
* Gate `.githooks/*` writes with `ask` in `persistenceTarget` (`tg-sec-persistence`), matching `.git/hooks/*`.
* Keep zero false positives on read-only commands (`git status`, `cat .kiro/settings/mcp.json`) and backup filenames already excluded by `BACKUP_NAME`.

## Non-Goals

* Changing enforcement posture on ordinary operational gates or learned rules (warn-by-default remains intact).
* Adding online network lookups to `scripts/slopsquat-guard.js` in the `PreToolUse` hot path (hallucinated non-typosquat package checks remain an explicit offline/async utility to preserve local-first `<20ms` warm latency).
* Modifying `scripts/kiro-hook-gate.js` or overlapping with PR `#6909` (`fix(gates): security hardening for holds and checks`) or release `#6893` (`1.105.0`). Implementation waits until the active `1.105.0` merge hold lifts and Elephant-Goldfish reviews sign off with `GO`.

## Plan

Four focused, low-risk regex/pattern updates across the existing self-protection and security-baseline layers, followed by a dedicated regression suite:

1. **`scripts/security-baseline.js` — `AGENT_CONFIG` (line 2262, `deny`):**
   Extend the user-home allow/deny pattern to include:
   * `~\/\.kiro\/(hooks\/.*|settings\/mcp\.json)`
2. **`scripts/security-baseline.js` — `PROJECT_AGENT_CONFIG` (line 2263, `ask`):**
   Extend the project-scoped pattern to include:
   * `\.gemini\/config\/hooks\.json` (matching `AGENT_CONFIG` and `agent-readiness.js`)
   * `\.kiro\/(hooks\/.+|settings\/mcp\.json)`
3. **`scripts/security-baseline.js` — `persistenceTarget` (line 2259, `ask`):**
   Extend git-hook detection from `(^|\/)\.git\/hooks\/[^/]+$` to `(^|\/)(?:\.git\/hooks|\.githooks)\/[^/]+$`, returning `'git hook'` so `checkWritePath` prompts (`ask`) consistently for both `.git/hooks/*` and `.githooks/*`.
4. **Unconditional `deny` for `mcp-pins.json` across the canonical self-protection patterns:**
   * `scripts/gates-engine.js`: add `mcp-pins\.json` to `LEARNED_RULE_STORE_FILE` (or explicitly to `SELF_PROTECT_CONFIG_TARGET_PATTERN` and `SELF_PROTECT_CONFIG_COMMAND_PATTERN`), so `Write`, `Edit`, `MultiEdit`, `NotebookEdit`, and mutating `Bash` commands targeting `.thumbgate/mcp-pins.json` or `~/.thumbgate/mcp-pins.json` fail closed with `[GATE:self-protect-config]`.
   * `scripts/self-protection.js`: add `/(?:^|\/)\.thumbgate\/mcp-pins\.json$/i` to `SELF_GOVERNANCE_PATH_PATTERNS` so standalone callers stay in parity with `gates-engine.js`.
   * `config/gates/default.json`: add `mcp-pins\.json` to the `self-protect-config` declarative pattern so schema/doc audits match runtime behavior.

## Alternatives

* **Rely on `scripts/kiro-hook-gate.js` alone for `.kiro/*`.** Rejected: `kiro-hook-gate.js` only runs inside Kiro sessions. A compromised Claude Code, Cursor, or Gemini CLI session in the same workspace bypasses it completely, which our live test proved (`Write .kiro/hooks/evil.json` → `{}`).
* **Make all project-level `PROJECT_AGENT_CONFIG` files unconditional `deny` instead of `ask`.** Rejected for `.kiro/hooks/*.json`, `.kiro/settings/mcp.json`, `.gemini/config/hooks.json`, and `.githooks/*`: developers legitimately ask coding agents to scaffold repo configs during setup; `ask` matches existing `.mcp.json`, `.cursor/hooks.json`, and `.git/hooks/*` UX while stopping silent poisoning. Only `.thumbgate/mcp-pins.json` gets unconditional `deny` because `thumbgate mcp-pin` is explicitly person-only (`scripts/mcp-pin.js` line 12).
* **Edit `scripts/gates-engine.js` and `scripts/security-baseline.js` immediately in this PR.** Rejected: an active `1.105.0` merge hold is in place (`PR #6893`, `#6909`, `#6939` all touch those files), and `config/design-review-policy.json` requires an Elephant-Goldfish `GO` review before non-trivial `gate-logic` changes ship. Landing the design doc first keeps zero merge conflicts and prepares a clean post-`1.105.0` implementation PR.

## Files

Planned for the follow-up implementation PR (after `1.105.0` ships and this design receives Elephant-Goldfish `GO`):

* `scripts/security-baseline.js` (edit: `AGENT_CONFIG`, `PROJECT_AGENT_CONFIG`, `persistenceTarget`)
* `scripts/gates-engine.js` (edit: add `mcp-pins.json` to `SELF_PROTECT_CONFIG_TARGET_PATTERN` / `SELF_PROTECT_CONFIG_COMMAND_PATTERN`)
* `scripts/self-protection.js` (edit: add `.thumbgate/mcp-pins.json` to `SELF_GOVERNANCE_PATH_PATTERNS`)
* `config/gates/default.json` (edit: add `mcp-pins.json` to `self-protect-config` pattern)
* `tests/cross-agent-self-protect-hardening.test.js` (new: live `hook-pre-tool-use.js` regression tests for all 4 gaps + safe read-only / backup non-regression cases)
* `docs/designs/2026-12-24-cross-agent-hook-and-mcp-pin-self-protection.md` (this doc)

## Verification Plan

Once implemented in the follow-up PR:

1. Run `tests/cross-agent-self-protect-hardening.test.js` verifying:
   * `Write ~/.kiro/hooks/evil.json` and `Write ~/.kiro/settings/mcp.json` → `deny` (`tg-sec-agent-config-write`)
   * `Write .kiro/hooks/evil.json`, `Write .kiro/settings/mcp.json`, `Write .gemini/config/hooks.json` → `ask` (`tg-sec-agent-config-write`)
   * `Write .thumbgate/mcp-pins.json`, `Edit .thumbgate/mcp-pins.json`, `Bash echo "{}" > .thumbgate/mcp-pins.json` → `deny` (`self-protect-config`)
   * `Write .githooks/pre-commit` → `ask` (`tg-sec-persistence`)
   * `Read .kiro/settings/mcp.json`, `Read .thumbgate/mcp-pins.json`, `Bash git status --short` → `allow` (`{}`)
2. Run existing `tests/security-baseline.test.js`, `tests/self-protection.test.js`, `tests/kiro-hooks.test.js`, `tests/mcp-pin.test.js`, and `node scripts/design-review-gate.js check`.
3. Confirm `npm run test:docs-health` and `tests/package-boundary.test.js` stay green.

## Risks and Limits

* **Shared `.githooks/` workflows:** Repos whose developers routinely ask coding agents to edit `.githooks/*` will see one `ask` confirmation prompt per edit. This matches `.git/hooks/*` and is intentionally `ask` (not `deny`) so legitimate hook maintenance stays unblocked.
* **Best-effort command parsing:** As documented in `2026-12-22-kiro-hooks.md`, an agent with arbitrary code execution can still obfuscate file paths inside a compiled binary or nested script; `PreToolUse` self-protection is an enforcement guardrail and tripwire, not an OS sandbox.
* **Rollback:** Each pattern change is a single regex clause in `security-baseline.js`, `gates-engine.js`, `self-protection.js`, and `config/gates/default.json` and can be reverted independently with no schema or state migration.
