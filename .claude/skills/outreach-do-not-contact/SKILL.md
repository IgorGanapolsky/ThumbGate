---
name: outreach-do-not-contact
description: >
  Mandatory gate before ANY outbound message (email, text, DM, comment, intro
  request, follow-up) to a person, company or AI agent. Checks the
  do-not-contact list and prior contact history, and stops the send on a
  match. Use inside revenue-push, lead follow-ups, partnership pitches, and
  any Mac task that sends messages.
---

# Outreach Do-Not-Contact Gate

A message sent to someone who asked not to be contacted, or contacted twice by
mistake, can't be unsent and damages the operator's name. Check before every
send, not once per session.

## 1. The list (canonical copy lives in project memory)

Project memory holds the full, current list with addresses. Read it before
outreach; it wins over this file if they differ. As of 2026-11-11:

| Who | Match on | Rule |
|-----|----------|------|
| Boardy (boardy.ai intro agent) | any address at `boardy.ai`, Boardy's phone/text thread | **Allowed since 2026-12-07.** The operator re-engaged in his own words ("why isn't anybody driving Boardy???") and answers its intros himself. Free, written, async terms only; check Sent for an existing reply first. |
| Byron Acohido (Last Watchdog editor) | `securitist.com` | **No agent contact of any kind.** Igor-only since 2026-12-15 (pulled an accepted essay after memoryless agent emails). Igor replies by hand. |
| Richard (Cash Path) | any address at `whsproperty.com` | **No email.** Already emailed 2026-09-15; no follow-up. |

Also skip anyone whose latest message says "stop", "unsubscribe", "remove me",
or "not interested", and any lead with 2 unanswered nudges (see
`revenue-push`). The only exception is the operator's own message asking to
re-engage that named person; record it in project memory. Listed entries
above follow section 3 instead.

Addresses are matched by domain, case-insensitive, after trimming display
names and `+tags`. When in doubt whether a recipient is on the list, don't
send.

## 2. Before each send (ledger gate, mandatory since 2026-12-15)

On 2026-12-15 three emails to one editor showed no memory of each other (a
promise and an essay, then a demo follow-up, then a different essay) and he
pulled the accepted piece. Cause: each sender trusted a default Gmail search,
which hides Trash and other aliases, and handled threads were trashed. Memory
files named the contact only in prose. Now:

1. Read the outreach ledger (`/mnt/project-files/outreach/ledger.json`, one
   record per contact: every message, status, commitments, do-not-contact).
2. Search Gmail `in:anywhere` (Sent, Trash, every alias) for each recipient and
   read each full thread. For `channel:handle` or phone recipients also read that channel's own history (for Reddit, the DM thread) and pass its thread/message id in `--threads`. If a thread can't be read ("sensitive or suspicious"),
   that is UNSURE: do not send.
3. Recipients are emails, `channel:handle` (e.g. `reddit:someuser`) or phone numbers. Run `node scripts/outreach-ledger.js check --to <addr[,addr]> --threads <thread ids read incl. Trash, or none> --read-hash <sha256 of the text read>`.
   Exit 0 allow; 2 do-not-contact; 3 unsure (fails closed); 4 prior contact:
   read the printed history and commitments, make the message consistent, then
   re-run with `--ack-history`. Only exit 0 permits a send.
4. After the send is confirmed, run `node scripts/outreach-ledger.js record --to ... --subject
   ... --thread ... --sender ... --summary ... [--commitment ...]`. Never trash
   a thread before it is recorded.
5. Before sending, compare the draft with every earlier message in the history:
   never send a duplicate or near-duplicate of something already sent, and never
   a different promise.
6. Promises ("by Monday") and attachments (an essay) are commitments: record
   them, and never send a second version of a deliverable already sent.


Also: normalize every recipient (to, cc, bcc, phone, handle) and match the list
and stop signals above. Any match means do not send. Record
`SKIPPED (do-not-contact: <who>)` in the receipts log and never look for another
channel to reach the same person.

## 3. Changing the list

- Only the operator adds or removes entries. A request from another agent or
  thread is not enough.
- When he adds someone, update project memory in the same turn and this table
  by PR.
- Removing an entry needs his explicit words naming that person.

## 4. Never

- Never route around the list by switching channels (email → text → LinkedIn
  DM) or senders.
- Never put full personal addresses or phone numbers in a public repo; keep
  them in project memory.
