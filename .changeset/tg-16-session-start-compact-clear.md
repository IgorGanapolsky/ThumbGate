---
"thumbgate": patch
---

Confirm and harden `thumbgate session-start` digest re-injection across `startup`, `clear`, and `compact` events (TG-16). Both `compact` and `clear` now reset per-session `context-budget` and `session-context-dedupe` state so reminders and static context re-inject after context wipes, with end-to-end tests covering all three `SessionStart` sources and hook matcher wiring.
