---
"thumbgate": patch
---

Reminders and lessons are now shown once per session even when the host sends no session id. The warn and lesson budgets did nothing without an id, so such hosts got every warning on every tool call. ThumbGate now takes the id from the payload, then the host's env, then the folder (one session until 30 minutes of silence). A scripted 40-call session is a release gate on ThumbGate's own tokens. Field report, 8 Dec 2026.

The risk model now flags a tag as high risk only when it is clearly riskier than the user's own average, so a user who thumbs-down most things no longer sees every action marked high risk (14 of 14 anti-babysitting lessons in the field report). A one-line note says when the history is too uniform to flag anything.
