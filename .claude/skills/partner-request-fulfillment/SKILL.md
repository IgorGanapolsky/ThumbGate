---
name: partner-request-fulfillment
description: >
  Finish what a partner, directory, marketplace or listing site asked for:
  an asset change, a corrected description, a logo, screenshots, a link fix.
  Use when an email or message from a partner asks the operator to change
  something, or says "let me know when you make the change".
---

# Partner Request Fulfillment

A partner who asks for a change is waiting on us. "I'll take a look" is not
an answer. Deliver the change, then reply once.

## 1. Work out exactly what they asked

1. Read the whole thread, including quoted history (`igor-email-handling`).
2. Look at the live page they are talking about. Download the asset it
   actually serves (for example the `<img>` the listing renders) and view it.
   Find the defect yourself: a frame or margin baked into an icon, a wrong
   size, stale copy, a broken link.

## 2. Build the fix from the source of truth

- App icons: the product repo (for example `macos/AppIcon.icns` in
  `mac-yolo-safeguards`), not a screenshot. macOS icons carry a transparent
  margin and a shadow, so directories that round icons themselves want a
  full-bleed square: crop to the opaque body, fill the corners with the
  artwork's own background, export a 1024x1024 PNG. Preview it with the
  site's rounding applied before sending.
- Copy: the product's own site and README, never older drafts. Quote only
  live prices.

## 3. Apply it

1. If the change can be made from the operator's account and that account is
   reachable from this session, make it and verify the live page shows it.
2. If it can't (a login only his browser holds), reply once with the finished
   asset attached and ask the partner to swap it in. Offer to upload it
   instead if they prefer. Don't send him a to-do.
3. Run `outreach-do-not-contact` on the reply recipients. On a match, do not
   send, and record `SKIPPED (do-not-contact: <who>)`.
4. Reply in the channel that carried the request. For email, send from the
   same address as the rest of the thread, then trash the thread and verify
   it left the inbox (`igor-email-handling`).

## 4. Partnerships

If the partner builds with coding agents, the request is also a lead. Don't
pitch inside a fulfillment reply. Note the lead (`revenue-push`) and follow
up separately, after the change has landed.
