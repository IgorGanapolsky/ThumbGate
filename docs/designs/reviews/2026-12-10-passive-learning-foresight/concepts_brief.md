# Concepts brief: passive learning and foresight

Assumptions (written by the author because no one was available to answer; derived from the repository and the CEO's 10 Dec 2026 direction):

- Goal: ThumbGate learns from session outcomes without a thumb, predicts repeat mistakes, suggests a first step, and is measurable.
- Hot path untouched: no gate, hook or config/gates edit; no model call anywhere.
- Slice: deterministic signals from Claude Code transcripts, the audit trail and existing thumbs; 2-session qualify rule; at most 3 briefing lines at session start; lessons only (no gates); a walk-forward backtest versus thumbs-only.
- Out of scope: auto gates, LLM re-wording, other hosts' transcripts, cross-machine sync.
- Honest claim: "flagged before it recurred", measured by backtest; behaviour change is measured later by the lesson holdout arm.
