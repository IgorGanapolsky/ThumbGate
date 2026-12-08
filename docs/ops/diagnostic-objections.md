# Agent Risk Diagnostic: objection playbook

Source: Igor, 2026-12-08. Offer facts: $1,800 fixed, 48 hours, refund if the report lists fewer than three high-risk calls you did not already know about (Terms 2.4). Never promise catch counts.

| # | Objection | Underlying concern | Rebuttal |
|---|-----------|--------------------|----------|
| 1 | "We already have logging / an EDR / a gateway" | Visibility is enough | Restate their incident. Logging tells you after; the gate checks before the call runs. The report lists the exact calls it would have stopped. |
| 2 | "Just show me a demo" | Avoid commitment | A demo on our machine does not prove it on yours. The diagnostic runs on your setup for 48 hours; three concrete findings you did not know about, or a refund. |
| 3 | "$1,800 is a lot" | Price vs free tools | Only after naming their incident: fixed price, refund condition. Do not invent incident costs. |
| 4 | "We need this for the whole team" | Local-only fear | Valid. Shared team rules are not shipped; say so. Rules are created on their machine; Pro is one person today. |
| 5 | "Will the rules break legitimate work?" | False positives | Rules are explicit, local, visible and removable. The refund condition covers the case where nothing real is found. |
| 6 | "We are waiting for a platform vendor" | Prefer big-vendor control plane | Do not disparage. The diagnostic is 48 hours and the gate stays installed on free either way. |
| 7 | "I need to check with security / my manager" | Procurement | Offer the report format and Terms 2.4. Ask which recent incident prompted the call. |
| 8 | "Send docs / I will try free" | Self-serve | Fine; free gives a permanent block in minutes. Offer the diagnostic for the report. |

Secondary answers:
- "What if we stop paying?" Rules stay saved on their machine; Free enforces 3 learned rules; Pro keeps all active.
- "Does it work with our MCP server or framework?" Say what is covered (Claude Code, Cursor) before invoicing.
- "Longer pilot?" The 14-day team pilot is request only at /pilot; the diagnostic stays 48 hours.
- "Source / on-prem control plane?" Not offered.

## Ledger: record on every call
1. Which objection came first (number above).
2. Whether a specific recent incident was named before it.
3. Whether the prospect had already seen a permanent block (free install or proof asset).

Post-audit: offer Pro at the existing $19/month for 7 days after the report. Do not offer team seats.
