---
"thumbgate": patch
---
Security: the local dashboards (`thumbgate dashboard --open` and `thumbgate pro`) now answer on this computer only. Earlier versions listened on every network address. After you update, close any dashboard that is still running and open it again. To allow your network on purpose, set `THUMBGATE_DASHBOARD_HOST=0.0.0.0`.
