---
"thumbgate": patch
---

Gates now see chat messages sent to people: a new warn-only `outbound-chat-send` gate covers Microsoft Teams (Graph chat and channel messages, Office webhooks), Slack, Discord and Telegram sends. URLs held in shell variables are expanded before matching, HTTP tool request bodies are read, and Graph `/sendMail` is caught by the email floor. Workflow-sentinel warnings now name their top reasons.

