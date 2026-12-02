---
"thumbgate": minor
---

Silent self-update: ThumbGate now keeps itself current with no prompts. Hooks check npm every 4 hours (was 24) in the background, install a release only after it has been `latest` for an hour, only with npm provenance and never when deprecated, self-test the new build before and after the swap, and roll back automatically if it fails. Deprecating a release on npm rolls every machine back. Older global, npx and plugin copies hand off to the self-updating runtime, so every install path runs the same newest build. After an update the next session shows one line: "ThumbGate updated to vX (was vY)." Installs retry without install scripts under npm 12's allow-scripts policy. `check-update` no longer reports a GitHub tag that npm doesn't serve yet. Off: `THUMBGATE_NO_AUTO_UPDATE=1` or `{"autoUpdate": false}` in `~/.thumbgate/config.json`.
