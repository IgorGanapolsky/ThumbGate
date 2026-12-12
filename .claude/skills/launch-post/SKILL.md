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
  without signing up (`https://thumbgate.ai/preview` runs in the browser). The
  maker's first comment tells the story, the numbers, the limits, and how to
  reproduce. Igor must be around to answer for the first few hours.
  **HN forbids generated text in posts and comments** ("Please don't put
  generated text in HN posts"; "Don't post generated text or AI-edited text",
  checked on `newsguidelines.html` 2026-12-11). For HN, write a facts sheet,
  not prose: each fact a bullet with its measurement. Igor types the title and
  the first comment himself. Never hand him agent prose to paste into HN, and
  re-check that page each launch since it changes.
- **Subreddits:** read the sidebar rules first (Reddit blocks automated reads,
  so this is a step for whoever posts). Different text per community, never a
  cross-post of the same body. Disclose "I built this".
- No vote or comment requests anywhere, no invented user counts, stars or
  testimonials (`revenue-push` §2).

## 4. Gate before it leaves

1. `claim-calibration` on the full text.
2. `buyer-copy-parity` so the checkout a reader may reach says the same things.
3. `outreach-do-not-contact` if the post names or tags anyone.
4. Save the draft to `docs/launch/<venue>-<yyyy-mm>.md` with the claims table.
5. Ask Igor in one line naming the venue and the account it posts from. Posting
   is his yes, every time. No agent holds his HN or Reddit login, so "yes"
   means hand-off links he taps from his phone:
   - HN: `https://news.ycombinator.com/submitlink?u=<urlencoded repo URL>`
     (no title prefill; his words).
   - Reddit: `https://www.reddit.com/r/<sub>/submit?title=<enc>&text=<enc>`,
     built with `python3 -c 'import urllib.parse as u; print(u.urlencode({...}))'`.
     Add a disclosure line if the sidebar asks for one about AI help.
   Put both links in the draft file and in the reply to Igor. After it is posted, log the URL as a receipt
   (`receipts-or-blocked`) and draft (do not post) replies to comments.
