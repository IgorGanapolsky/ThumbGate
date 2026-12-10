---
"thumbgate": minor
---

Add `thumbgate rule-preview --pattern "<regex>"`: replays a pattern over your audit trail and reports how many past calls it would have hit and how many you had allowed, so you can see a rule's effect before relying on it. Read-only. Idea taken from Cerbos' practice of checking a policy change against real requests before switching over.
