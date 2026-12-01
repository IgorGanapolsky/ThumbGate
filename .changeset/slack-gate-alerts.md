---
"thumbgate": minor
---

Optional Slack alerts: set `THUMBGATE_SLACK_WEBHOOK_URL` to a Slack incoming webhook and every gate block or approval hold posts to that channel (gate, tool, project, redacted reason; never the tool input). Only `hooks.slack.com` URLs are accepted, each gate alerts at most once per project per 10 minutes, and delivery runs detached so hooks never wait. `THUMBGATE_SLACK_ALERT_WARN=1` also posts warnings.
