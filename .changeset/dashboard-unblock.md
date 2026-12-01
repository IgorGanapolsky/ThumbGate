---
"thumbgate": minor
---

The local dashboard (`npx thumbgate dashboard --open`) gets an Unblock panel: it lists thumbs-down holds, active overrides and the gates that refused calls, releases holds, and grants or ends a one-hour audited override for a non-catastrophic gate. The `/v1/unblock` routes answer only on loopback, never on the hosted server.
