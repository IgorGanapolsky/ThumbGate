---
"thumbgate": patch
---

CLI usage pings now go to thumbgate.ai, the host the install funnel reads, instead of the legacy Railway host. A server with `THUMBGATE_TELEMETRY_FORWARD_URL` set copies each ping it receives to that URL (best effort, loop-guarded, credentials not passed on), so pings from older installs still reach the funnel.
