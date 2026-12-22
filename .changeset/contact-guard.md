---
"thumbgate": minor
---

Contact guard: an agent's email or message to a person is now refused before it runs when the agent has not read its history with them (inbox, sent and trash), when another agent is already working with them, when they replied and the owner has not seen it, when the message contradicts an open promise, or when they are do-not-contact. New `thumbgate contacts` command (review, inbound, commit, commit-done, show, dnc, seen, release). `THUMBGATE_CONTACT_GUARD=warn` turns the first four into advice; do-not-contact stays a block.

Do-not-contact domains ship as SHA-256 hashes (`config/dnc-domain-hashes.json`) and the guard reads the private outreach seed, so the public repo names no contact.
