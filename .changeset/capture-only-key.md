---
"thumbgate": patch
---

Add an optional capture-only API key (`THUMBGATE_CAPTURE_KEY`, 24+ characters) that opens only `POST /v1/feedback/capture`, so a hosted relay such as the Slack thumbs function can record feedback without holding the admin key.
