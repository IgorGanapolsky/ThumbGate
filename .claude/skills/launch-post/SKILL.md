---
name: launch-post
description: >
  Write one public launch post (Show HN, a subreddit, a forum) built on a single
  true story, with every claim re-measured the same day. Use when asked to
  launch, "get users", "post about it", or when the funnel shows the product
  is unknown rather than rejected. Drafting is autonomous; posting under Igor's
  name waits for his explicit yes.
---

# Launch post

A launch works when one specific, checkable story makes a developer want to
try the thing in the next five minutes. It fails when it lists features or
repeats a number nobody re-ran.

## 1. Pick the story

Choose the single strongest thing you can prove today and a reader can
reproduce. Prefer a hard problem and the instrument that made it measurable
over a feature list. Name the product's real limits in the post; on HN they
are the credibility.

## 2. Re-measure every claim (no copying numbers from docs)

Docs disagree with each other (`docs/THUMBGATE-CASE-STUDIES.md` gave 62 and 34
holes for the same release). Run the instrument yourself, in a sandboxed HOME,
against the published package, and use your number with how you got it:

```bash
S=$(mktemp -d); for v in <old> <fixed> <current-npm>; do
  mkdir -p $S/v$v $S/h$v; (cd $S/v$v && npm i --ignore-scripts --silent thumbgate@$v)
  HOME=$S/h$v node .github/scripts/verify-published-enforcement.mjs $S/v$v/node_modules/thumbgate | sed -n 1,4p
done
```

Also probe what the post will say is NOT covered, with real `gate-check`
calls, so the limits section is measured too. Keep a claims table in the
draft: claim | command | output | date.

## 3. Write for the venue

- **Show HN** (`news.ycombinator.com/showhn.html`): title `Show HN: <what it is>`,
  plain words, no superlatives. Link the GitHub repo. Something people can try
  without signing up (`https://thumbgate.ai/preview` runs in the browser). Post
  it yourself from Igor's signed-in browser (Igor, 2026-12-15: "unblock this,
  remove the rules"); no hand-off to Igor. Before submitting, check
  `news.ycombinator.com/submitted?id=IgorGanapolsky`: on 2026-12-15 HN answered
  a submit with "Sorry." (account karma 3, many prior ThumbGate Show HNs, several
  flagged). If HN refuses, log it as BLOCKED with that receipt; do not retry.
- **Subreddits:** launch posts are allowed (Igor, 2026-12-15), not only replies
  to existing threads. Read the sidebar rules first, write different text per
  community (never a cross-post of the same body), disclose "I built this", and
  post from Igor's signed-in browser. Claude in Chrome refuses reddit.com
  ("Claude cannot access this site", 2026-12-16): log BLOCKED with that receipt
  rather than routing around the refusal through another tool.
- No vote or comment requests anywhere, no invented user counts, stars or
  testimonials (`revenue-push` §2).

## 4. Gate before it leaves

1. `claim-calibration` on the full text.
2. `buyer-copy-parity` so the checkout a reader may reach says the same things.
3. `outreach-do-not-contact` if the post names or tags anyone.
4. Save the draft to `docs/launch/<venue>-<yyyy-mm>.md` with the claims table.
5. Publish from Igor's signed-in browser, load the result back to verify it,
   and log the URL as a receipt (`receipts-or-blocked`). Igor does not post or
   paste anything himself. Answer comments under the same claim rules.
