---
"thumbgate": patch
---

Persist warm fallback snapshots to `/data/warm-cache` (`RAILWAY_VOLUME_MOUNT_PATH`) for `/v1/dashboard`, `/v1/search`, `/v1/lessons/export`, and `/v1/metrics/real` so post-deploy cold starts serve the last known good response immediately while refreshing in the background; add revision-aware SWR caching, write-triggered off-request-path pre-warming, and sequential hosted startup warming for `/v1/lessons/export` and hot endpoints.
