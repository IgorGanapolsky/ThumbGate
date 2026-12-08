# Agent Risk Diagnostic: delivery playbook

Offer (Igor, 2026-12-08): $1,800 fixed. ThumbGate runs for 48 hours on the buyer's own Claude Code or Cursor work. The buyer gets a written report of the calls ThumbGate blocked, warned on or held, plus the rules their thumbs-downs created. The gate stays installed on the free tier. Page: `/agent-risk-diagnostic`. Booking: the existing Calendly kickoff event, invoiced after the call. Nobody takes card details on the page or the call.

Not promised: any number of catches, a refund, shared team rules (not shipped), or "it never happens again". If the 48 hours show nothing risky, the report says so.

The retired $499 Setup Sprint is a different offer and stays retired (`/diagnostic` answers 410).

## Booking questions (set in Calendly)
Email, agent used (Claude Code, Cursor, other), one sentence about a recent close call. Nothing else.

## 15-minute call
1. Confirm they use an agent that runs tools in their own repos.
2. Ask what bad call or near-miss they have seen.
3. Show the deliverable: the report outline below and one example block from `npx thumbgate inventory`.
4. Restate price ($1,800 fixed), timing (48 hours) and that an invoice follows the call.
5. Close, or book a follow-up. Log the outcome in Linear.

## Objections
- Too expensive: it is a fixed diagnostic, not a subscription. Compare it to the cost of one incident review, not to $19.
- Can I just use the free version: yes. The diagnostic is for seeing it work on your real work and having the first rules written with you.
- Not ready: the gate stays installed on the free tier. Nothing is lost by waiting.
- Can the whole team be included: one machine and one agent per diagnostic. For several people, offer the request-only 14-day pilot at `/pilot`.

## Delivery (budget 10 to 12 hours)
1. Kickoff call: `npx thumbgate init` with them, agree the repos in scope.
2. Baseline: they work for 48 hours; they thumb down what goes wrong.
3. Report: from the shared local log and `npx thumbgate inventory`. Sections: what the agent tried, what was blocked, warned and held (with the log line behind each), the rules created from their thumbs-downs, the false-block rate, what to fix first.
4. Debrief: 15 minutes. Say plainly what the free tier keeps (3 learned rules active) and what Pro adds (every learned rule active, recall, lesson search, exports) at the current Pro price ($19/month or $149/year). Team-shared rules are not shipped; do not sell them.

## Metrics
`/v1/metrics/real` paidPath: `diagnosticPageViews`, `diagnosticLinkClicks`, `diagnosticKickoffClicks` and `diagnosticKickoffBySource`, plus the pilot equivalents. Calls booked and diagnostics closed are counted from Calendly and invoices by hand; Pro seats from `paidOrdersAllProducts`.
