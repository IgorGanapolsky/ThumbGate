---
"thumbgate": minor
---
Contact guard: an agent's email or message to a person is checked before it runs, and a check flags it when the agent has not read its history with them (inbox, sent and trash), when another agent is already working with them, when they replied and the owner has not seen it, when the message contradicts an open promise, or when they are do-not-contact. New `thumbgate contacts` command (review, inbound, commit, commit-done, show, dnc, seen, release). By default the first four are advice and the send runs; `THUMBGATE_CONTACT_GUARD=block` makes them refuse the send. Do-not-contact blocks either way. Do-not-contact domains ship as SHA-256 hashes (`config/dnc-domain-hashes.json`) and the guard reads the private outreach seed, so the public repo names no contact.
