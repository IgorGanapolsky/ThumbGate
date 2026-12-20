# ThumbGate Moat

**Decision (2026-12-12): open core, paid at the server.** Everything that runs on a developer's machine is free and MIT, forever. Everything we charge for is enforced by a hosted control plane ThumbGate operates, so nobody can unlock it by editing a local JavaScript file. The machine-readable boundary is [`docs/business/open-core-boundary.json`](business/open-core-boundary.json), and `tests/open-core-boundary.test.js` keeps this file and that config in agreement.

This replaces the earlier two stories that contradicted each other: "permissive everything, the moat is hosting" (this file, 2026-05-18) and "put the learned models and exporters behind a local paywall" ([`docs/business/COMMERCIALIZATION_STRATEGY.md`](business/COMMERCIALIZATION_STRATEGY.md), 2026-07-09). A paywall inside MIT code is a speed bump, not a moat.

## Why this call

ThumbGate has $0 revenue and needs adoption more than secrecy. Every competitor and reference company we checked on 2026-12-12 keeps the local engine open (or free) and charges for the org control plane:

| Company | What is open or free | What is paid |
|---|---|---|
| Semgrep | Community Edition engine, LGPL-2.1; free for up to 10 contributors | Teams from $30 per contributor per month: cross-file Pro rules, AI triage, SSO |
| Sentry | Source under FSL-1.1-Apache-2.0; free Developer plan for one user | paid Team and Business tiers (SAML + SCIM on Business), Enterprise custom |
| PostHog | MIT outside `ee/`; free tier used by 97% of companies | Usage above free limits and advanced features |
| Supabase | Apache-2.0; free plan | Pro from $25/mo; Team from $599/mo for SSO, SOC 2, ISO 27001 |
| Snyk Agent Scan (ex-Invariant mcp-scan) | Apache-2.0 scanner | Snyk platform: Team from $25/mo, enterprise credits |
| Guardrails AI | Apache-2.0 framework | Guardrails Pro: managed validation, dashboards, enterprise support |
| NVIDIA NeMo Guardrails | Apache-2.0 | No direct product fee |
| Lakera Guard (Check Point) | Community: 10k requests/month free | Enterprise: SSO, RBAC, SIEM, self-hosting |
| Lasso Security | MIT `claude-hooks` | Enterprise platform deployed through Claude Code's enterprise hooks, with an audit trail |
| Pillar Security | None | Platform listed on AWS Marketplace at $175,000 per 12 months; Runtime Guardian runs in the pre-tool hook of Claude Code, Codex and Cursor, with MDM-managed hooks |
| Claude Code (native) | Local hooks and permission rules | Server-managed settings need a Claude for Teams or Enterprise plan |

Two lessons follow. First, nobody wins by hiding the engine; they win by owning the org's policy, audit and admin surface. Second, platform-native controls (Claude Code managed settings) and enterprise vendors (Pillar, Lasso) already sell "org-enforced pre-tool hooks". ThumbGate's distinct position is one control plane across every coding agent plus rules that learn from the team's own feedback.

## The boundary

**Free and MIT (local):** the PreToolUse gate runtime and CLI, every agent adapter, the built-in gates, feedback capture, the local lesson DB and recall, local auto-promotion, the learned models running locally, exports of your own local data, and the single-machine dashboard.

**Paid (hosted, server-enforced):**

- **Team, $24 per seat per month (five seats minimum, 14-day free trial, the current checkout).** Shipped and server-enforced today: shared warn and deny rules that every teammate's machine pulls from the hosted `/v1/team` API, Slack or webhook alerts to the owner for secret-leak blocks and break-glass overrides, and an owner-only hash-chained audit log (`/team`). Planned, not yet built: signed org policy bundles, reviewed fleet-wide promotion of learned rules, a hosted org dashboard of blocks across seats, server-signed compliance receipts, and managed rule packs.
- **Pro, $19/mo or $149/yr.** As sold today, Pro keeps every learned rule active (Free keeps 3) and adds recall, lesson search and exports. Those limits are checked by `scripts/license.js` and `scripts/entitlement.js` in MIT code, so today's Pro is a convenience tier, not the moat. The planned server-enforced Pro surface is personal cloud sync and backup across machines.
- **Enterprise, by proposal:** SAML SSO, SCIM and roles, MDM and managed-settings rollout kits, SIEM export, and an adapter-fix SLA.

Only the shipped Team items above are generally available. The planned Team items, personal cloud sync and every Enterprise item are not generally available yet (`docs/COMMERCIAL_TRUTH.md`, `status` in `docs/business/open-core-boundary.json`). Pricing and sales copy must not describe them as shipped until they are.

## What is retired as a moat

- **Local entitlement gating** (`scripts/entitlement.js`, `scripts/license.js`) stays as a convenience, but it is never sold as protection. The source is MIT and anyone can remove the check.
- **Private Core secrecy.** As of the 2026-05-18 audit, 212 of the 216 scripts in `ThumbGate-Core` also ship publicly. Core holds 4 non-public scripts (`hook-rlhf-cache-updater.js`, `hook-verify-before-done.sh`, `prove-subway-upgrades.js`, `rlhf-search.js`) and pre-release staging. It is not the moat surface.

## What this means for engineering

- New features that run locally land in the public MIT repo by default.
- A paid feature must be enforced by the hosted service. A pull request that adds a paid feature that only a local check enforces is rejected.
- Local free-tier caps are not a monetization mechanism. Move them toward generous defaults in a separate change that does not collide with other open work.
- `tests/public-core-boundary.test.js` and `tests/public-bundle-ratchet.test.js` stay green. They prove that public CI does not need Core; they do not create an IP split.

## How to re-evaluate

Revisit this decision if a fork ships a hosted competitor that gets traction, or if Team seats do not convert after design partners have used org sync. Relicensing the runtime would break the README's "free and MIT-licensed forever" promise, so it stays off the table.
