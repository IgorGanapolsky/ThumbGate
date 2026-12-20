# Version: v1.0.0 — 2026-12-20
# The Articulation Gap: turn "what you meant" into agent gates

Inspired by Daniel Miessler's articulation / ideal-state framing (original
ThumbGate implementation; no copied text). Agents fail less from weak models
than from unstated intent: goal, constraints, money limits, approval
triggers, forbidden actions, escalation, success criteria.

## Free lead magnet (template)
Paste free-form context (voice transcript, Slack thread, CLAUDE.md). Get back:
1. **Intent brief** — goal / constraints / money limits / approval triggers /
   forbidden / escalation / success, with secrets redacted first.
2. **Gap questions** — everything unstated is flagged, never guessed.
3. **Human confirm** — nothing enforces until you confirm the brief.
4. **Draft gate policy** — deny / require-approval / escalate rules, inert
   until reviewed and installed as ThumbGate PreToolUse gates.

## Money path
Free brief template (this doc + `scripts/intent-brief.js`) → install free
local gates → Team $24/seat/mo for shared policy sync + audit across
5–100-seat eng teams (Claude Code / Codex / Grok Build / Kiro / Gemini CLI).
Pro $19/mo ($149/yr). Pilot request-only, no public price.

## Try it
```js
const { parseIntentBrief, confirmBrief, draftGatePolicy } = require('./scripts/intent-brief');
const brief = parseIntentBrief(pastedContext); // gaps[] = ask, don't guess
const policy = draftGatePolicy(confirmBrief(brief, 'your-name'));
```
Truth rules: no absolute "zero incidents" claims; draft policy enforces
nothing until installed; redaction is best-effort, review before sharing.
