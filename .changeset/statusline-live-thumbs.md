---
"thumbgate": minor
---

The status line now reacts to your thumbs: a fresh 👍 lights up green and a fresh 👎 red (reverse-video flash for 8 seconds, then a steady glow for a minute). The flash alternates each second when Claude Code re-runs the status line on a timer (`"refreshInterval": 1` in the `statusLine` setting). Both effects are on by default and optional: `thumbgate statusline-effects off` turns them off, `thumbgate statusline-effects on --flash off` keeps the color but stops the flashing; env vars `THUMBGATE_STATUSLINE_GAMIFY=0` and `THUMBGATE_STATUSLINE_FLASH=0` do the same.
