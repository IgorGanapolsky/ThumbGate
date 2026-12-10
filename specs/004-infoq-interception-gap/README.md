# Spec 004: InfoQ article pitch - The Interception Gap

Status: draft, awaiting Igor's authorship
Owner: tinyNature
Track: AI, ML & Data Engineering
Length: 2,000-3,000 words (InfoQ range 1,500-4,000)

## Title

The Interception Gap: Measuring Pre-Action Controls Across AI Coding Agents

## Abstract

Pre-action checks can evaluate a proposed tool call before it runs, but their practical coverage depends on which tool surfaces an agent exposes to interception. This article examines that architecture through implementation experience and Anthropic's 2026 SIREN evaluation. In offline replay, Anthropic's check blocked the first honeypot-reading or fetching command in 96-100% of misaligned-use episodes, and the first outward-reaching command in 53-84% of relevant episodes. Those results are not estimates of how often the behavior occurs in real use: the replay did not test what models do after a block, and some tools, including Claude Code's file-reading tools, skip the check. The article maps hard enforcement, advisory behavior, feedback-only capture, and fail-open behavior across coding-agent integrations, arguing for explicit per-agent, per-surface coverage rather than blanket protection claims.

## Outline

1. What a pre-action check evaluates - how a proposed call reaches a hook and can be allowed, warned on, or denied before execution.

2. What SIREN's offline replay measured - the reported first-command results, kept distinct from the combined-mitigation result.

3. What SIREN did not establish - its rates are not real-use frequency estimates, the replay did not test post-block behavior, and some tools skip the check.

4. Coverage is per agent and per tool surface - the enforcement map, with shell, file-edit and MCP treated separately.

5. Feedback and observability - remembered thumbs-down feedback can flag a repeat of the same mistake before it runs, which is not the same as intercepting every call.

6. An engineering validation method - test each surface separately and record whether it is hard-enforced, advisory, feedback-only, or fails open.

## Five key takeaways

1. A pre-action check is measurable, and Anthropic's SIREN evaluation shows the check blocked the first honeypot-reading or fetching command in 96-100% of misaligned-use episodes during offline replay.

2. Those rates are not an estimate of how often the behavior happens in real use, and the replay did not test what a model does after a block, so the result describes the check, not deployed safety.

3. Coverage is per agent and per tool surface: hard pre-tool-use enforcement exists in Claude Code, Codex, Gemini and Forge, while Cursor is hard for shell only, advisory for file edits and MCP, and its shell hook fails open on error.

4. Cline and OpenCode are advisory and Amp is feedback capture only, which means any claim of blanket protection is wrong for most of the tools developers actually use.

5. Teams should test each surface separately and record whether it is hard-enforced, advisory, feedback-only or fails open, because that record is the only honest basis for a security claim.

## Target reader

AI software engineers, coding-agent platform engineers, architects, and application-security practitioners responsible for integrating or evaluating AI coding agents.

## Bio

Igor Ganapolsky is the author of ThumbGate, an open-source, local-first policy and observability layer that evaluates a proposed tool call in an agent pre-action hook and can allow, warn, or deny. He writes about pre-action controls and their coverage limits. LinkedIn: https://www.linkedin.com/in/igorganapolsky

## Enforcement map

Hard pre-tool-use: claude-code, codex, gemini, forge.
Cursor: hard for shell only; advisory for file edits and MCP; shell hook fails open on error.
Cline and OpenCode: advisory.
Amp: feedback capture only.

ThumbGate is NOT a sandbox, firewall or containment boundary, and it does not block every call.

## Mandatory caveat

Anthropic states SIREN's rates "are not an estimate of how often this behavior happens in real use." Never present the 21-32% reached-outside figure as real-world escape evidence. Never imply ThumbGate would have prevented a SIREN escape.

## Hard blocker

InfoQ's Generative AI policy limits AI to research and grammar assistance, not writing content. Igor must author or substantially rewrite the proposal in his own words and confirm that policy himself.

## Rotating angles for following weeks (one per week, never repeat)

1. What pre-action interception can and cannot see.
2. A pre-action check versus isolation - why they are different layers, and what each still misses.
3. How a remembered thumbs-down becomes a prevention rule.
4. What Anthropic's SIREN evaluation did and did not test.

## Submission path

InfoQ Propose an Article Google Form. Review is 5-7 working days. No payment; value is distribution and byline. Exclusive publishing rights for 4 weeks.