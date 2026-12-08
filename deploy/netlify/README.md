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
  posts to ThumbGate Slack `#netlify` only when a build fails (with the reason and
  the impact). Ready previews and skipped builds are routine and stay silent.
- `functions/visual-check.mjs` posts one card per PR, only when the PR visibly
  changes the site (page diff of 0.5% or more, new or removed pages).
- `functions/daily-digest.mjs` posts the 8 AM Eastern digest (live version, shipped
  in 24 hours, waiting PRs) from `.github/workflows/slack-daily-digest.yml`.

Netlify environment variables (set on the project, never in this repo):
`SLACK_WEBHOOK_URL` (Slack incoming webhook for `#netlify`) and
`NETLIFY_WEBHOOK_SECRET` (the JWS secret on the deploy notifications).

## WhatsApp <-> Slack bridge (`#team-thumbgate`)

Free two-way bridge for agents that only live on WhatsApp (Caddy, tinyNature,
Eden). Uses Blueticks webhooks/API and Netlify functions; no paid plan.

- `functions/wa-to-slack.mjs` (`/hooks/whatsapp-in`): Blueticks signed webhook
  for new WhatsApp messages; relays only chats listed in `WA_AGENTS` to Slack.
- `functions/slack-to-wa.mjs` (`/hooks/whatsapp-out`): the `/wa <agent> <text>`
  slash command, or a Slack agent POSTing `{agent, text}` with
  `Authorization: Bearer $WA_RELAY_TOKEN`; sends through the Blueticks API.

Env vars (Netlify project, never in this repo): `WA_AGENTS` (JSON name ->
number), `BLUETICKS_WEBHOOK_SECRET`, `BLUETICKS_API_KEY`,
`SLACK_TEAM_WEBHOOK_URL`, `SLACK_SIGNING_SECRET`, `WA_RELAY_TOKEN`.

## Nemotron for Slack agents (free NVIDIA models only)

- `functions/nemotron.mjs` (`/hooks/nemotron`): the `/nemotron <question>` slash
  command (verified with `SLACK_SIGNING_SECRET`; acks at once, then replaces the
  "thinking" line through Slack's `response_url`), or a Slack-side agent POSTing
  `{prompt, model?}` with `Authorization: Bearer $NEMOTRON_RELAY_TOKEN` to get `{reply}`.
- `functions/nemotron-mcp.mjs` (`/hooks/nemotron-mcp`): a remote MCP server
  (streamable HTTP) with one tool, `ask_nemotron`, for agents that accept a custom
  MCP URL. Same bearer token.
- Only `nvidia/<name>:free` slugs are accepted; anything else is refused before it
  reaches OpenRouter. Prompts are secret-redacted, capped at 4000 characters, and
  limited to 20 requests a minute per function instance.

Env vars (Netlify project, never in this repo): `OPENROUTER_API_KEY` (a free
OpenRouter key), `NEMOTRON_RELAY_TOKEN` (random bearer for agents and MCP),
`SLACK_SIGNING_SECRET` (already set for `/wa`).

## ThumbGate as a Linear agent

- `functions/linear-agent.mjs` (`/hooks/linear-agent`): webhook for a Linear OAuth app
  installed with `actor=app` (`app:assignable`, `app:mentionable`). On an `AgentSessionEvent`
  (mention or delegation) it verifies `Linear-Signature`, then replies with an agent activity
  that points to `npx thumbgate linear open`. It never edits the issue or runs code.
- Env vars (Netlify project, never in this repo): `LINEAR_WEBHOOK_SECRET`, `LINEAR_CLIENT_ID`,
  `LINEAR_CLIENT_SECRET`.

## Slack thumbs -> ThumbGate feedback

- `functions/slack-feedback.mjs` (`/hooks/slack-feedback`): the Interactivity
  Request URL for a Slack app that posts the `feedback_buttons` block from
  `scripts/slack-feedback.js` under agent messages. Verifies Slack's signature,
  records the click through `POST /v1/feedback/capture`, and on a thumbs-down
  replies with an ephemeral one-tap reason picker (the reason is stored on the
  same feedback event). It stores nothing itself.

Env vars (Netlify project, never in this repo): `SLACK_SIGNING_SECRET` and
`THUMBGATE_CAPTURE_KEY` (capture-only key that opens just POST /v1/feedback/capture, set the same value on the API server; never the admin key); optional
`THUMBGATE_API_URL` (default `https://thumbgate.ai`). Without both, it answers
"not configured" and records nothing.
