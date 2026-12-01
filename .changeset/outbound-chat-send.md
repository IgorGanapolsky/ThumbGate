---
"thumbgate": patch
---

Gates now see chat messages sent to people: a new warn-only `outbound-chat-send` gate covers Microsoft Teams (Graph chat and channel messages, Office webhooks), Slack, Discord and Telegram sends. URLs held in shell variables are expanded before matching, HTTP tool request bodies are read, and Graph `/sendMail` is caught by the email floor. Workflow-sentinel warnings now name their top reasons.

Repeat warnings are cut: a built-in check (network egress, PR threads, task scope, workflow sentinel and the other default warn gates) warns the first time it fires in a session; repeats are left out of the agent's context and counted as `muted` in gate stats. Learned rules, outbound sends and secret checks always show. `THUMBGATE_VERBOSE_WARNINGS=1` shows every repeat.
