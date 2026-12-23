# Kiro thumbs loop v1.0.0 — 2026-12-20
Ranked 1-5: typed 👍/👎 capture to `.thumbgate/feedback-log.jsonl` with ack;
behavior tags; per-tag 7-day-half-life decay scores; ≤5-line session context;
kb draft after 2+ explicit downs, enforced only after Igor yes; retire flags
(never delete); 20% deterministic holdout replay; read/`--help`/`grep -c`
guardrails; override-fail message names gate/window; honest refused≠warned
per agent/project with repeat rate. Module: `scripts/kiro-thumbs-loop.js`.

v1.1.0 wiring: `hook-auto-capture` (Claude UserPromptSubmit + Cursor via
cursor-prompt, agent-tagged) calls `captureFromHook` with duplicate-delivery
dedupe and a one-line ack; `session-start` injects `sessionContextFromDir`
(≤5 lines); Kiro steering instructs capture + session-context read (advisory,
no prompt hook in Kiro).
