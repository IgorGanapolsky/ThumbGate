---
name: linear-code-sandbox-guard
description: Operate Linear Code (Workbench Local & Cloud) and Linear Reviews on IgorGanapolsky/ThumbGate with zero unapproved AI-credit spend, native linear:extension risk scores, and full repo gates.
---

# Linear Code Sandbox Guard (ThumbGate)

## 1. Runtime & AI-Credit Guardrail
- Default routine coding work to **Workbench Local Coding** (`$0` Linear AI credits; runs Claude Code, Codex, or Antigravity on Igor's Mac and stays controllable from Linear desktop/mobile).
- Use **Cloud Linear Code** only when explicitly requested for laptop-closed execution or live cloud preview recordings, and never trigger extra paid Linear credit purchases without explicit approval.

## 2. Cloud Environment Baseline (`IgorGanapolsky/ThumbGate`)
When configuring `Settings -> Linear Code -> Environments` for `IgorGanapolsky/ThumbGate`:
- **Runtime:** Node.js `22` (or `24`).
- **Prepare script:**
  ```bash
  npm ci
  ```
- **Development server (for live Preview screenshots/recordings):**
  - Command: `node src/api/server.js`
  - Port: `8787` (or set `PORT=3000` in the command if pairing with port `3000`)
- **Custom MCP connector (Workbench `+ -> MCP connectors -> Add custom MCP`):**
  - URL: `https://thumbgate.ai/mcp`

## 3. Mandatory PR Gates Before Opening or Updating a PR
1. Include the Linear issue ID (`AGENT-<number>`) in both branch name and PR title.
2. Keep changed lines `<= 1000`:
   ```bash
   node scripts/pr-size-check.js --base origin/main --head HEAD --max-lines 1000
   ```
3. If adding or modifying any packaged file in `package.json` `files`, add a PR-specific JSON receipt under `tests/package-budget/receipts/` and verify:
   ```bash
   node --test tests/package-boundary.test.js
   ```
4. Wire every new `tests/*.test.js` into `package.json` `scripts.test` and verify:
   ```bash
   node --test tests/test-suite-parity.test.js
   ```
5. Run static security preflight:
   ```bash
   node scripts/codeql-preflight.js --base origin/main --head HEAD
   ```
6. Add a `.changeset/*.md` entry for user-facing changes and never claim unverified npmjs availability or hardcode stale semver strings on `public/install.html`.

## 4. Native Linear Reviews Metadata (`<!-- linear:extension -->`)
Emit spec-compliant `riskScore` + `onBehalfOf` metadata for Linear Reviews directly from ThumbGate without requiring a Linear API token:
```bash
node scripts/linear-review-extension.js \
  --level 1 \
  --sha "$(git rev-parse HEAD)" \
  --agent claude \
  --explanation "Unit tests, package-boundary, and CodeQL preflight passed" \
  --area "Verification:1:All local checks green" \
  --visible
```
Paste the emitted HTML comment into the PR description or review comment so Linear Reviews renders the risk tree and agent attribution natively.
