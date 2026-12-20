# Regulated ICP outbound — fintech / healthcare / mid-market SaaS / B2B ERP
Version: v1.0.0 — 2026-12-20
## Target list build (free, verified signals only)
Source: recon script orgs 10-150 devs committing CLAUDE.md/AGENTS.md + stack (terraform/prisma/k8s) + sector filter (fintech/health/ERP keywords in org description/site). Decision-maker = top committer on agent config file. Public email only; else GitHub/LinkedIn touch within caps. Seed queue: Carly 123 eligible + HubSpot import CSV; sector-tag during weekly enrichment. No fabricated accounts — list populates from recon rerun after GitHub rate-limit reset.
## Template A (email, Touch 1)
Subject: CLAUDE.md vs deterministic gates at {{Company}}
{{FirstName}} — saw {{Signal}} at {{Company}}. In {{sector}}, one agent-run migration or cloud mutation against prod credentials is an audit finding, not just an incident. Markdown rules drift; ThumbGate evaluates the tool payload locally before execution, holds high-blast-radius actions for approval, and logs every block. 45-sec stack-specific demo: {{link}}. If your devs are fully sandboxed with no prod/staging credentials, this is not a priority — say so and I will close the loop. Worth a 5-seat policy config to test, or off base? — Igor, ThumbGate (thumbgate.ai)
## Template B (DM)
{{FirstName}} — quick one: as your team adopts Claude Code/Codex, are risky shell/DB mutations stopped by prompt rules or by local PreToolUse hooks? Built an open-source deterministic gate (thumbgate.ai); happy to send the policy spec for your stack.
Rules: ledger+judge+dedupe, 15-min/24h, never-send Hank/Joey/Chec, no audit/pilot price in outbound, invite No.
