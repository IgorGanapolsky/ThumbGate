---
"thumbgate": patch
---

Connector sign-in renewal now allows one retry with the old key for 2 minutes, so a lost reply no longer signs you out. Refused renewals and sign-ins lost at server start are logged and shown in `/health`, so a mass sign-out is seen in minutes.
