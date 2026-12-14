---
"thumbgate": patch
---

Production deploys once a day at 07:17 UTC instead of every hour, and a manual deploy needs `urgent=true` with a reason, so a merge no longer takes thumbgate.ai down for about 30 seconds in business hours. A new uptime check alerts the owner through Slack and email when the site goes down and when it recovers.
