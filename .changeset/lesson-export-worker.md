---
"thumbgate": patch
---

Hosted API: `POST /v1/lessons/export`, which `thumbgate sync-hosted` calls at the start of a session, is built in one child process at a time and shared between callers for up to one minute, or until a lesson or its project changes. A burst of syncs can no longer freeze the site. When it is busy the route answers 503 with `Retry-After`. The exported lessons are unchanged, and a local server builds them in about half the time.
