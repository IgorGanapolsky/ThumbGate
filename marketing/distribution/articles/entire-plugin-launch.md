# ThumbGate × Entire Launch Distribution Kit (2026-12-18)

Canonical landing page: https://thumbgate.ai/entire
One-click plugin install: https://thumbgate.ai/entire/install
Launch blog post: https://thumbgate.ai/blog/2026-12-18-entire-self-serve-plugin
GitHub repo: https://github.com/IgorGanapolsky/ThumbGate

---

## 1. Entire Discord (`#showcase` / `#plugins`)

Built a self-serve **ThumbGate** plugin for Entire right after today's launch!

**Entire** captures the agent sessions and checkpoints behind every commit. **ThumbGate** is the deterministic pre-action firewall that blocks destructive commands (`rm -rf`, force-push, secret exfiltration, MCP rug-pulls) before they execute — and now enforces the same gate automatically inside Entire Trails.

What it does:
- Scans commit metadata + linked Entire checkpoints and agent session transcripts on every push and Trail change
- Reports a blocking `thumbgate` Check Suite (`policy-gates` + `secret-scan`) and redacted Trail Review Findings
- Short-lived Ed25519 Plugin JWT auth verified via `https://thumbgate.ai/entire/.well-known/jwks.json` — zero stored passwords or long-lived tokens
- Pairs with local `npx thumbgate init` (Claude Code, Cursor, Codex, Gemini CLI) and Entire OIDC Service Accounts

Try it free on any Entire project: https://thumbgate.ai/entire

---

## 2. Bluesky / X Launch Post

Entire just launched self-serve plugins, Go SDK, and Service Accounts.

We built the **ThumbGate** plugin for Entire so every agent checkpoint & Trail gets a deterministic pre-action safety and secret gate automatically:
- Scans Entire checkpoints + transcripts
- Reports blocking `thumbgate` Check Runs & redacted Trail Findings
- Short-lived Ed25519 JWT/JWKS auth (zero long-lived secrets)

Install on your Entire project in 30 seconds: https://thumbgate.ai/entire
Launch post: https://thumbgate.ai/blog/2026-12-18-entire-self-serve-plugin

---

## 3. LinkedIn Post

Entire records *what* AI coding agents did (Trails, checkpoints, full session transcripts).
ThumbGate decides *what they are allowed to do* — deterministically, with zero LLM in the gate.

With Entire's launch of self-serve plugins, Go SDK, and OIDC Service Accounts today, we shipped the official **ThumbGate plugin for Entire**:
1. **Before execution (local):** `npx thumbgate init` blocks destructive shell commands, force-pushes, and credential leaks inside Claude Code, Cursor, Codex, and Gemini CLI in milliseconds.
2. **At review & merge (Entire forge):** The ThumbGate plugin inspects every push and Trail change, scans linked agent checkpoints and commit metadata, writes a blocking `thumbgate` Check Suite, and publishes redacted Trail Review Findings.
3. **Zero long-lived secrets:** Ed25519 Plugin JWTs verified via live JWKS + repo-scoped installation tokens + raw-body SHA-256 webhook verification.

Free for individuals & open-source repos; Pro & Team plans add shared rules, Slack alerts, and hash-chained override audit logs.

Install in 30s: https://thumbgate.ai/entire
Read the engineering note: https://thumbgate.ai/blog/2026-12-18-entire-self-serve-plugin

---

## 4. Hacker News / Show HN / Dev.to

**Title:** Show HN: ThumbGate for Entire – Deterministic pre-action firewall plugin for Entire Trails

**Summary:**
Entire (entire.com) just launched self-serve plugins, a Go SDK, and OIDC Service Accounts. We built an open-source, zero-dependency Entire plugin inside ThumbGate (`src/integrations/entire-plugin.js`) that connects Entire's checkpoint/transcript capture to ThumbGate's deterministic pre-execution policy and secret-redaction engine:
- Ed25519 Plugin JWT signing + live JWKS (`https://thumbgate.ai/entire/.well-known/jwks.json`)
- Raw-body SHA-256 + EdDSA webhook verification with single-use `jti` replay protection
- Reads commit checkpoints & transcripts via repo-scoped `contents:read` tokens
- Reports `thumbgate` Check Runs (`policy-gates`, `secret-scan`) and redacted Trail Review Findings

Live page & install: https://thumbgate.ai/entire
Code: https://github.com/IgorGanapolsky/ThumbGate/blob/main/src/integrations/entire-plugin.js
