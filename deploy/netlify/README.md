# Netlify deploy previews

Netlify project `thumbgate` (team igorganapolsky, free plan) builds a static
copy of `public/` for every pull request and comments the preview link on the
PR. Production stays on Railway at https://thumbgate.ai.

- `build.sh` copies `public/` into `dist/`, then `render.js` fills the
  placeholders the production server fills per request (prices, origin
  links) from `scripts/hosted-config.js` defaults and strips analytics tags.
  There is no npm install.
- `ignore.sh` keeps production builds rare: each costs 15 of the 300 free
  monthly credits, while previews are free.
- `functions/deploy-to-slack.mjs` receives Netlify's signed deploy webhook and
  posts one line per finished deploy to ThumbGate Slack `#netlify`.

Netlify environment variables (set on the project, never in this repo):
`SLACK_WEBHOOK_URL` (Slack incoming webhook for `#netlify`) and
`NETLIFY_WEBHOOK_SECRET` (the JWS secret on the deploy notifications).
