---
"thumbgate": patch
---

Hosted signups now join the SendPulse list through the embedded "ThumbGate site signup" form, so new subscribers get the ThumbGate confirmation email instead of SendPulse's generic one. `SENDPULSE_FORM_HASH` overrides the form; `SENDPULSE_FORM_URL` + `SENDPULSE_FORM_SENDER` still select a legacy simple form.
