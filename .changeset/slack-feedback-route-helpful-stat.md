---
'thumbgate': minor
---

The dashboard footer now shows how helpful your lessons have been: the share of 👍 votes across lessons that were voted on, with the up and down counts. Also adds the Netlify route a Slack app can use for 👍/👎 on agent messages (`/hooks/slack-feedback`, off until its signing secret and an API key are set on the Netlify project): a click is recorded through the capture API, and a 👎 gets a one-tap reason picker.
