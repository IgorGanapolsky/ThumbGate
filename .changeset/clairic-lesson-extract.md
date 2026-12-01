---
"thumbgate": minor
---

Thumbs-downs written in prose can now become checks. `scripts/clairic-lesson-extract.js` sends the feedback text to Cloudflare's Clairic extraction model (Workers AI) and keeps the command only when Clairic read it from the feedback at an exact character span with confidence of at least 0.75 (less sure answers are listed for a person to review). `lesson-to-check` uses the cached command and backtests it like a recorded one, so an extracted command can only block after 30 days of real calls back it. Off by default; turn it on with `THUMBGATE_CLAIRIC_URL` + `THUMBGATE_CLAIRIC_TOKEN` (hosted Worker in `workers/clairic-extract`, capped inside the Workers AI free allocation) or `THUMBGATE_CLAIRIC=1` with your own `CLOUDFLARE_ACCOUNT_ID` + `CLOUDFLARE_API_TOKEN`.
