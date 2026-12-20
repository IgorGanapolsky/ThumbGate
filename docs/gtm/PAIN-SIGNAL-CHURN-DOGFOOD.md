# Pain-signal, churn-interview, and dogfood-to-PR routines

Version: v1.0.0 — 2026-12-20 · Owner: Muse · Cadence: daily cron `duet-gtm-daily`

## 1. Pain-signal & sentiment scan (daily)
Scan X, Reddit, Hacker News, and GitHub issues (public only, read-only) for:
"Claude Code wiped", "agent deleted", "prompt injection connector",
"YOLO mode disaster", "agent force-pushed", "Claude Duet broke".
For each real signal: log URL + date + one-line summary to the receipt log;
draft (never auto-post) one `@thumbgateai` Short hook and one founder-outreach
angle within 24h. Engagement caps/ledger/judge apply to any send.

## 2. User & churn interview pipeline (weekly roll-up inside daily cron)
Inputs: GitHub stars/issues, install opt-ins, checkout starts without
completion, support/reply threads. Rank top 5 highest-signal people weekly.
Outreach is draft-first through the send gate (ledger, judge, dedupe,
never-send list); offer a 15-minute call, async option always included.
No guessed emails, no scraping private data, $0 tools only.

## 3. Dogfood-to-PR loop
Any ThumbGate friction Igor or a lane hits (noisy rule, false positive,
confusing message) becomes: (a) a one-line entry in the dogfood log,
(b) a spec note with acceptance criteria, (c) a PR or a filed issue the same
day. Voice notes count as input; transcript → spec → PR, no manual steps
for Igor.

## 4. Morning digest steering (RLHF taste)
Digest = top 4–5 priorities only. Igor corrections ("not a priority",
"already done", "rank X higher") are recorded and applied to the next
digest's ranking. Draft-only gate: proactive lanes ship 80%-complete drafts
or PRs for approval; external sends still pass ledger/judge/duplicate checks.

## Receipts
Every run appends to `~/workspace/duet/gtm-receipt-log.md`: signals found,
drafts made, interviews queued, dogfood items → PR/issue links. Zero-signal
days still log a receipt. ThumbGate only — no real-estate, health, or travel.
