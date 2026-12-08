# ThumbGate positioning, December 2026 (from the HBR/OpenAI agent-work research)

Status: working draft. Every product claim below is checked against the repo at v1.83.6. Anything not shipped is marked NOT SHIPPED and must not appear in copy.

## What the source says (and what I could not read)
HBR, "Research: How Companies Are Organizing Work Around Agents" (Dec 3, 2026) is paywalled. I read the summary and the underlying OpenAI/Wharton working paper (first ~40% verbatim, the rest via a model summary). The article body, any named org models and the Virgin Atlantic example were not readable. The "org models" below are therefore my own labels from the paper's patterns, not HBR's.

What the research says:
- Use is shifting from asking an AI to delegating work to it. Heavy users run several agents at once and rely on reusable skills.
- Over 10% of users manage 3 or more agents at once. Skill use rose from 5.4% to 26.6% (Mar to Jun 2026).
- Adoption depends on access to systems, review processes and shared context. Human oversight stays essential.
- HBR's five manager priorities: connect agents to systems, extend access beyond engineers, teach delegation and review, capture successful practices so colleagues reuse them, give teams ambitious goals.
- Caution: most data is OpenAI's own staff, who use agents far more than outside firms.

The gap this opens for ThumbGate: when one person delegates to many agents, the bottleneck is review. A human cannot read every command. The feedback a human gives (a thumbs-down and a reason) is the scarcest input, and today it vanishes at the end of the session.

## New one-liner
Recommended: **"ThumbGate is the feedback loop for AI coding agents: a thumbs-down becomes a check before the next command, and your corrections become data you own."**

Homepage hero (changed 2026-12-07, after the reworded-repeat benchmark reached 14 of 20): "Your agent shouldn't need the same correction twice." The lede carries the spine "Claude's memory remembers your corrections. ThumbGate checks them." (softened 2026-12-07: a learned rule warns by default, and a real Claude Code test did not stop a re-requested command; restore "enforces" only when the opt-in hold ships with proof, AGENT-3751) It is locked by tests. The one-liner above is for the README, directory listings, social bios and pitches.

Retired framings: "self-improving firewall" (overclaims: the model is not retrained) and "sentiment tracker" (see below).

## Value pillars (each maps to a shipped command)
1. **Corrections stick.** 👎 with a reason becomes a lesson, then a rule that warns before the next matching command. Catastrophic commands and secret leaks are denied by default. (shipped: capture, lessons, gates)
2. **You can see if the agent is getting better.** `thumbgate stats` shows approval rate and recent trend. `thumbgate effect` shows how often the same mistake came back after a lesson, per 100, plus blocks later overridden (likely false positives). `thumbgate recap` is a shareable summary. (shipped)
3. **The checks tune themselves, with you in control.** `thumbgate improve` proposes loosening a check people keep overriding and tightening one that keeps firing. Proposals apply only with `--apply`; unattended mode only tightens. (shipped)
4. **Your feedback is training data you own.** Pro exports DPO preference pairs (`thumbgate export-dpo`) so you can fine-tune or evaluate with your own data. (shipped, Pro; ThumbGate does not train anything itself)

## What we do not claim
- **"Sentiment tracker."** Not shipped as text sentiment analysis. What ships is a thumbs signal: approval rate, recent trend, repeat-mistake rate. Say "approval and repeat-mistake tracking", never "sentiment analysis". Building real sentiment on feedback text is a possible later feature and would need its own design review.
- **"LLM improver."** The model is not retrained (README says so). ThumbGate improves the agent's behavior through lessons and checks, tunes its own checks, and exports data. Say "improves how your agent behaves", never "improves the LLM".
- **"HRLHF."** Say "human-feedback loop" and "RLHF-style preference data". ThumbGate collects and exports the human feedback; it does not run reinforcement learning. Do not use "RLHF" as a product claim.

## Buyer personas, by how the work is organized
| Persona | How they work | Fit today | Message |
|---|---|---|---|
| Solo delegator (primary) | One developer running several Claude Code/Cursor agents in parallel | Shipped. Free tier, Pro $19/mo | "You cannot read every command. Teach the agent once; the check runs in every session." |
| Agent-team lead | One person managing many agents, reviews output | Pilot, request only; no self-serve team plan | "See whether your agents repeat mistakes: approval trend and repeat rate." |
| Platform or DevEx owner | Standardizing skills, plugins and shared context | NOT SHIPPED: team-shared rules | Do not pitch yet. Collect pain via the pilot form. |
| Security or compliance reviewer | Needs oversight and evidence | Partial: secret-leak and catastrophic-command denies, receipts | "Pre-action checks and a log of what was blocked." No audit history for managers (NOT SHIPPED). |

Decision on record: individual developers first, team pilot secondary, never sell the roadmap.

## Messaging rules
- Lead with the pain: the agent repeats the mistake you already corrected.
- Warning vs Denied vocabulary stays exact (config/product-facts.json).
- No download counts. No "team-wide", "cross-seat", "shared lessons" (banned claims).
- Cite the research as context only, with its caveat: "OpenAI's own data shows heavy users run 3+ agents at once". Do not imply HBR or OpenAI endorse ThumbGate.

## Output you can verify (added 2026-12-08)

Prompted by a long Elon Musk interview, "The Singularity is Here with Elon Musk" (YouTube JtqP8AufO64). We use it as a prompt, not as an endorsement, and we do not quote anyone's opinion of ThumbGate from it. Two things in the transcript are checkable:

- 40:32 to 46:28: the speaker says one person with agents ("Grokbot") can start a company doing digital work, and that anyone can run a large number of bots.
- 1:21:55: digital capability advances fast, but "shaping atoms is much harder than moving electrons", with thousands of supply-chain issues to solve.

The transcript has no speaker labels. Lines about not paying for people's time (1:28) and about people valuing human views (1:23:04, 47:17) read like the host, so we do not attribute them to Musk.

What we take from it for ThumbGate, and claim only this much:

- When agents produce the output, the part left for a person is judgment: what is acceptable, and proof that it held. ThumbGate keeps that judgment as thumbs, lessons and checks.
- The proof is `npx thumbgate effect --receipts`, which lists each correction and whether the same mistake came back. It is evidence of repeat mistakes, not a promise of fewer.
- Not claimed: replacing hourly work, any revenue effect, or that Musk said anything about guardrails.
