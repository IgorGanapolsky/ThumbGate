---
"thumbgate": patch
---

A store route can now say `"ownerCorrections": true`. A `capture_feedback` call on that route marked `reviewOrigin: "human"` is then saved as the owner's own thumb, tagged `owner-relayed`, so corrections the owner relays through an agent count in their numbers. Only the owner's route file (`~/.thumbgate/store-routes.json` or `THUMBGATE_STORE_ROUTES`) can turn this on; without it an agent's claim is still recorded as automated.
