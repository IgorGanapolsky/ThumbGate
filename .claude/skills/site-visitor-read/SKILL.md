---
name: site-visitor-read
description: Read thumbgate.ai visitor data (Microsoft Clarity first) and act on it. Use when asked whether Clarity or analytics are being used, to improve the site from real visits, or for the dated visitor read in the daily re-score.
---

# Site visitor read

## Sources, in this order

1. **Clarity dashboard**, in a browser that already has the sign-in: project
   ThumbGate, last 7 and last 30 days. Read sessions, bot sessions excluded,
   unique users, top user, top pages, scroll depth, active time, dead and rage
   clicks, quick backs, script errors, devices, performance and the funnel.
2. **`/admin` "Visitor behavior" tab** (Clarity's export), only if a signed-in
   session already exists.
3. **Orion**, if connected: overview, recommendations, conversion. It is a
   separate recorder, and its gaze figures are predictions. Never report an
   Orion number as a Clarity number.

If no route works, write `no fresh read` and name what was missing.

## Limits

- Never look up, print or copy the Clarity export token or an admin key. Leave
  Railway variables, Clarity settings and email preferences alone.
- The consent banner stays as it is: nothing loads before Accept. So the data
  misses everyone who did not accept.

## Reading it

- Date every reading: the source, the window and the time you looked (Eastern).
  Never carry an older number forward as if it were new.
- Check the top user. One visitor with a large share of sessions is probably us
  testing. Say how many sessions are left without it.
- Fewer than 30 outside sessions in the window is too few for rates. Act only on
  a confirmed recommendation or a problem seen from 3 or more visitors.
  Otherwise ship nothing, or one small reversible fix labelled unproven.
- This repo is public. Keep visitor numbers out of code, comments, commits and
  PR text; put them in the private record or the project thread.

## Verify a fix

1. Run the focused tests.
2. Serve `public/` locally (theme files use absolute paths, so `file://` shows
   the wrong colors) and look at 390 px and 1440 px.
3. After the deploy, check the live build (`/health` `buildSha`).
4. Read the same sources again after at least 7 days. A change in a small sample
   is a lead, not proof.
