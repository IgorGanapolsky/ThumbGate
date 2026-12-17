# Positioning, December 16 2026: ThumbGate is the gate that learns with you

Decision (Igor, 2026-12-16): stop leading with out-of-the-box gates. CrowdStrike, Cloudflare and Claude Code's own built-in safety checks cover generic dangerous commands better than a static blocklist can. Lead with what only ThumbGate has: rules that come from your own corrections and get better with use.

## One line
The guardrail that learns your rules from your thumbs-downs.

## Who it is for
Individual developers and small teams who use Claude Code every day and keep correcting the same agent mistakes.

## Proof points (verified on a fresh install of 1.102.0 from install.sh, Dec 16 2026)
- One `thumbgate capture --feedback=down` with a reason, then the next matching command returned a PreToolUse warning that quoted the reason, in a new process. A repeated action was also auto-promoted to a gate.
- `rule-preview` and `gate-audit` replay a rule over past calls before it is trusted. A learned check that passes the 30-day replay (under 2% of its matches were calls you let through, backtested over 50+ of your calls) is promoted from Warning to Denied. A check you thumb down repeatedly can also be promoted to a blocking gate without that replay.
- `effect`, `stats` and `recap` show what the rules blocked and which blocks you overrode; `lesson-consolidate` and `lesson-health` find duplicate and stale lessons.

## What we stop leading with
Catastrophic-command blocklists as the headline, "deterministic gates", and feature counts. They stay as the free floor, in one line.

## Words we may not use (the product cannot show them today)
Reinforcement learning, RLHF, self-evolving, self-healing, "learns and adapts automatically", predictive suggestions. config/product-facts.json bans the last one; foresight and `improve` only advise or propose.

## Product gaps to build (pitch is ahead of product here)
1. Learning without a thumb: only repeated-action promotion exists. Proactive learning from whole sessions is not shipped.
2. Self-improvement: `improve --apply` is gated and manual; nothing retunes rules on its own.
3. Team learning: rules are not shared automatically. A person can push selected rules with `thumbgate team push` and teammates pull them as team gates.
4. A visible "your gate got better" number over time (effect exists, no trend of rule quality).
