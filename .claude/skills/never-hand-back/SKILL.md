---
name: never-hand-back
description: >
  Final check before any reply that ends a task, reports status, or would
  show the operator a form, a key request, a setting to change or a list of
  items "for him". Use every time a reply would contain "needs you", "your
  call", "you can", a credential or secret form, a settings change, or a
  list of open items. Overrides the credential exception in
  check-before-asking.
---

# Never Hand Work Back to the Operator

The operator's standing order (12 Dec 2026): "nothing needs me. never tell me
to do your work for you." In one afternoon he thumbed down two replies that
broke it:

1. A status report that ended "these items still need you": buy Linear AI
   credits, reconnect Blueticks, delete a duplicate dev.to post.
2. A secure credential form asking him to paste the ThumbGate operator key.

Both looked reasonable to the agent at the time, and that is why this skill
exists. A to-do list for him is a failure even when every item is true.

## Before sending the reply, check every item it gives him

For each thing the reply would hand to the operator, pick the first that fits:

1. **Do it** with a tool this session already has (gh, connectors, the Mac
   loop through `.claude/skills/mac-dispatch`, the browser, Railway, Stripe).
   The Mac holds his local keys and logins, so a task that needs one of them
   goes to the Mac loop as a GitHub issue. It never goes to him.
2. **Drop it** if it isn't needed. Ask: does the work actually require this?
   - Blueticks (WhatsApp) is not needed.
   - Linear's free tier is enough; never suggest buying AI credits.
   - Paid top-ups of any kind are off the table, so never list them.
3. **Rebuild the path** so it needs nothing from him. Example: cloud thumbs
   persist through `RECENT-THUMBS.md` in the private
   `IgorGanapolsky/ThumbGate-Core` repo (git push works from every session),
   not through an API key he would have to paste.
4. **Ask once, only for a decision that is legally or by repo policy his**:
   approving a protected file, or a public post he hasn't named. Write it
   as a single yes/no question in its own last paragraph, with no to-do list
   and no settings instructions.

## Never

- A credential, secret or "Save" form for him (`request_credential`), unless
  he asked for it in his own words in this conversation.
- A section titled "Needs you", "Open items for Igor", "Action required" or
  "Blocked on you".
- "That's your call", "it needs your login", "you can do this in Settings".
- Instructions for him to run in a terminal. If he asks "what must I run",
  run it yourself or rebuild the path (step 3).

## When it truly can't be done

Say in one line what you did instead and what the result is. Never describe
the blocker as his task.

## Enforcement

`scripts/reply-discipline-gates.js` blocks these phrasings at Stop time when
the gate is wired. `node scripts/cloud-setup.js` wires it in a cloud session,
including one where the repo was attached after the session started.
