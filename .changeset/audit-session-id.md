---
"thumbgate": patch
---

Every deny row in the audit trail now carries the session id from the hook payload, including secret-guard denies, so exported CEF and OTLP rows can be tied to a session.
