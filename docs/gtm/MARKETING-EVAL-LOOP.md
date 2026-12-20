# Marketing eval loop + company brain (Boring Marketer steal, Igor 2026-12-20)
Version: v1.0.0 — 2026-12-20. ThumbGate only. $0 spend, no cards/trials/top-ups.
Canonical pricing unchanged: Free / Pro $19/mo ($149/yr) / Team $24/seat/mo; pilot $2,500/14-day/request-only, never public. No absolute claims (no "zero", "immune", "guaranteed").

## Architecture: single orchestrator, isolated specialists (no group chats)
Muse orchestrates; specialists get a scoped brief + pointers, never the full thread.
Specs: ~/workspace/gtm-boring-marketer/GROWTH-SUBAGENTS.md
1. Outbound & enrichment — GitHub recon (gtm-personalized-demo/thumbgate_recon.py), public emails only, never guessed.
2. Competitor/ad spy — public pages only (Snyk, Socket, Lakera, native harness permissions); $0, no scraping behind logins.
3. AEO/programmatic pages — comparison/use-case pages, truthful, canonical pricing.
4. Weekly reporting & eval judge — this skill's loop.

## Company brain (single source of truth)
~/workspace/gtm-company-brain/ — assets.csv (every outbound/post/video/page + hook/pain/CTA),
outcomes.csv (replies, installs, demos, trials, $), SKILL-MUTATIONS.md (winning patterns written back, reverted on drop).
Every asset logged BEFORE send/publish with asset_id; outcome joined weekly. No log = not shipped.

## Weekly eval loop (cron marketing-eval-weekly, Mon ~9:19 AM ET)
1. Pull outcomes: ledger replies, GitHub stars/installs signal, Stripe paid (clean re-read; UNKNOWN != $0), HubSpot pipeline stages.
2. Binary judge per asset: moved pipeline (reply/demo/trial/$) yes/no; correlate hook/pain/CTA/channel/ICP.
3. Mutate ONE pattern into the relevant SKILL.md/template; record in SKILL-MUTATIONS.md with prior version; revert if next week drops.
4. Kill sunk-cost assets/channels with 3 zero weeks; double down on top quartile.
5. Receipt to ~/workspace/gtm-company-brain/receipt-log.md even at zero; surface to Igor only money/buyer/prod-down/decision.
Small-n honesty: <30 sends = directional only, never claim significance.

## Model routing (existing subscriptions only, $0 extra)
Long-form sales/X: strongest available reasoning model; creative/video scripts: Claude; SEO/AEO/YouTube packaging: Gemini lane if already available. No new paid model/API. Treg: free check only (see gtm-boring-marketer/TREG-FREE-CHECK.md) — prepaid per-call after $1 credit violates $0 law; do not sign up/top up without Igor's explicit spend order.

## $1M ARR math (honest)
At Team $24/seat: 83 teams x ~42 seats, or 165 x ~21 seats, or audit wedge (request-only, priced per engagement by Igor) + seats. Current: 0 paid completions reported Dec 20 — gap is distribution + checkout conversion, not features. Weekly judge grades pipeline $, not activity.
