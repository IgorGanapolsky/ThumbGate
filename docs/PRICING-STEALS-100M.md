# Pricing steals → ThumbGate $100M plan (honest)
Version: v1.0.0 — 2026-12-21

Sources (Igor-supplied, read 2026-12-21): Pricingio SaaS Pricing Models 2026;
Chargebee Pricing AI Agents Playbook; Schematic Pricing Playbook (book page);
NFX Pricing the AI Workforce (Ramanujam autonomy/attribution).

## Truth first
- Paid orders: **0 Reported**; cleared revenue **UNKNOWN** (Stripe connector
  not_connected Dec 21) — not proven $0, and not a dollar of $100M yet.
- Canonical pricing LOCKED, unchanged by this doc: Free $0 / Pro $19/mo or
  $149/yr / Team $24/user/mo, 2-seat min. Pilot $2,500/14-day request-only
  (Entire-only, never in general templates, no public price).
- Hosts named correctly: Claude Code, **Grok Build** (not Cursor), Kiro,
  Codex (Beta), Gemini CLI.
- A block is never billed. Catastrophic + secret denies free, always.

## $100M arithmetic (hypothetical, NOT a forecast)
| Path | Math | Needed for $100M ARR |
|---|---|---|
| Pro only | $19×12=$228/yr | 438,597 subscribers |
| Team only | $24×12=$288/seat/yr | 347,223 seats |
| Team, 10-seat accts | $2,880/acct/yr | 34,723 accounts |
| Team, 50-seat accts | $14,400/acct/yr | 6,945 accounts |
| Pilots (revenue, not ARR) | $2,500 each | 40,000 pilots |

Milestones: $10k MRR = 527 Pro or 417 Team seats. $100k MRR = 5,264 Pro or
4,167 seats. Conclusion: $100M is a distribution + enterprise-expansion
problem, not a price-tweak problem. Pricing innovation is the wedge
(NFX), never the moat — moat = accumulated user rules + hosted intelligence.

## Steals applied
1. **Access vs consumption (Pricingio):** seat access stays predictable;
   consumption meter tested in SHADOW only (protected agents/repos), never
   surprise-billed. Pricing = operating cadence with knobs, reviewed quarterly.
2. **Autonomy/attribution/predictability (Chargebee + NFX):** ThumbGate =
   high autonomy, disputed per-incident attribution, spiky workload →
   hybrid seat + capacity. Outcome ledger REPORTED for ROI, never invoiced
   per block (perverse incentive + attribution disputes + bill shock).
   Credits/burn tables rejected: buyer confusion (Pricingio) for a safety
   product whose catastrophic denies must stay free.
3. **Schematic 2×2 Feature Value Matrix** (usage × perceived value;
   estimates labeled unmeasured until WTP interviews + usage data):
   - Leaders: learned prevention rules, memory/recall (Pro); shared rules +
     audit (Team). Catastrophic denies = leader kept FREE as trust wedge.
   - Fillers: dashboard charts — table stakes, never the paywall.
   - Add-ons: Gate Blame/evidence pack, agent-change inventory — low usage,
     high compliance value; WTP-test before any SKU (Igor approves pricing).
   - Detractors: per-block credits — cut, never ship.
4. **Schematic 4 Ts** gate every experiment: Transparency (public price
   unchanged), Trust (no per-block, denies free), Testability (metric +
   ship/kill + min sample pre-written), Time-to-value (value before paywall).
5. **NFX paid pilots:** pilot budget ≠ workflow budget. Pilots stay paid,
   success criteria co-created in buyer language (prevented repeats,
   false-positive ceiling, customer-supplied cost-per-incident — never
   invented), champion can retell ROI internally. Labor-budget framing:
   sell prevented agent incidents/review hours, priced as software.

## Experiments (harness: scripts/pricing-experiments.js)
- exp-capacity-meter-shadow — shadow capacity meter, zero charge.
- exp-outcome-ledger-roi — pilot ROI ledger, report-only.
- exp-annual-anchor — $149/yr presentation, completion + refunds guardrail.
- exp-addon-evidence-pack-wtp — 15 WTP interviews before any add-on SKU.
Each has pre-written ship/kill rules + min sample; no price change ships
without Igor's explicit approval and a Verified checkout receipt.

## What we will NOT claim
No $100M timeline, no outcome-based billing, no per-block/credit pricing,
no enterprise tier price (none approved), no Bayesian-optimization or
sandbox claims. Next evidence that matters: first paid dollar, pilot
conversion, checkout completion — in that order.
