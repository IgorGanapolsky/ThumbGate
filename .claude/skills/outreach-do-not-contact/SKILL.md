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
| A guest-essay editor (name and domain are in the private seed) | domain matched by hash in `config/dnc-domain-hashes.json`, subdomains included | **No agent contact of any kind.** Igor-only since 2026-12-15 (pulled an accepted essay after memoryless agent emails). Igor replies by hand. |
| OpenAI Partner Support | `partnersupport@openai.com` | Only the OpenAI Partner Network thread writes to it, by hand at Igor's word. No sweep or other thread; send nothing until it replies. |
| marblism.com | `marblism.com` and subdomains | Never contact. |
| Richard (Cash Path) | any address at `whsproperty.com` | **No email.** Already emailed 2026-09-15; no follow-up. |

Also skip anyone whose latest message says "stop", "unsubscribe", "remove me",
or "not interested", and any lead with 2 unanswered nudges (see
`revenue-push`). The only exception is the operator's own message asking to
re-engage that named person; record it in project memory. Listed entries
above follow section 3 instead.

Addresses are matched case-insensitive after trimming display names and
`+tags`; a listed domain also covers its subdomains. The machine-enforced
floor is the private seed (`THUMBGATE_OUTREACH_SEED` or `~/.thumbgate/outreach-seed.json`) plus `config/dnc-domain-hashes.json`; keep them in step with this table. When in doubt whether a recipient is on the list, don't
send.

## 2. Before each send (enforced by `scripts/outreach-ledger.js`, since 2026-12-15)

On 2026-12-15 three emails to one editor showed no memory of each other (a
promise and an essay, then a demo follow-up, then a different essay) and he
pulled the accepted piece. Cause: each sender trusted a default Gmail search,
which hides Trash and other aliases, and handled threads were trashed. The
gate now reads the history itself, so no agent can skip or invent it:

1. Run `node scripts/outreach-ledger.js check --to <recipient[,recipient]> --message-hash <sha256 of the exact message you will send>` for every
   recipient (to, cc, bcc). It checks the do-not-contact floor
   (the private seed and `config/dnc-domain-hashes.json`, subdomains included), then searches Gmail
   `in:anywhere` (Sent, Trash, Spam, every alias, and the recipient's company
   domain) through the Gmail API and hashes what it found.
   Recipients: email, a channel-qualified handle (`reddit:user`, `github:user`,
   `x:user`, `bluesky:handle`, `linkedin:slug`) or a phone number
   (`+1 555 123 4567`). A bare handle fails closed. For handles and phones,
   Gmail cannot see the history, so also pass `--channel-history <sha256 of
   the DM/comment/text history you read>`, or `--channel-history none` if empty.
2. Exit 0 allow (the recipients are reserved for you until record, release or
   expiry, default 30 min; the output prints the reservation token). 2
   do-not-contact: stop, never find another channel. 3 unsure: no Gmail
   credentials, API error, unparseable recipient, missing evidence, reserved by
   another sender (do other work), or a thread the ledger records that Gmail
   did not return; fix it, do not send. 4 prior contact (any Gmail thread found
   counts, even for a contact not in the ledger): read the printed history and
   commitments, make the message consistent, then re-run with
   `--ack-history <hash>` using the hash the gate printed. A new message changes
   the hash, so an old acknowledgement fails. 5 duplicate: this exact message
   was already sent; never resend it. Only exit 0 permits a send.
3. Gmail access comes from `OUTREACH_GMAIL_TOKEN`, or `OUTREACH_GMAIL_CLIENT_ID`,
   `OUTREACH_GMAIL_CLIENT_SECRET` and `OUTREACH_GMAIL_REFRESH_TOKEN`. Without
   them every email check exits 3. Never paste those values into chat or a commit.
4. After the send is confirmed, run `node scripts/outreach-ledger.js record --to ... --thread ... --subject ... --sender ... --summary ... --message-hash ... [--reservation <token>] [--commitment ...]`
   (thread, subject, sender, summary and message hash are required; pass the
   reservation token from your check, or the reservation stays until it expires). It writes
   the working ledger (`$OUTREACH_LEDGER`, else `/mnt/project-files/outreach/ledger.json`
   where writable, else `~/.thumbgate/outreach-ledger.json`) and releases the
   reservation. Never trash a thread before it is recorded. If you decide not
   to send, free it: `node scripts/outreach-ledger.js release --to ... --reservation <token>`.
5. Promises ("by Monday") and attachments (an essay) are commitments: record
   them. Never send a duplicate of a message already sent, and never send a
   second version of a deliverable already sent.
6. Also check phones and handles against the list and the stop signals above.
   Any match: do not send; record `SKIPPED (do-not-contact: <who>)` in the
   receipts log. Replies to an inbound message still run steps 1-5.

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
