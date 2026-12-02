---
"thumbgate": patch
---

When a free install learns a rule past the 3-rule cap, the message now says which rule it was ("this was rule #4, so it is saved but not enforced"), and an anonymous `rule_cap_hit` event (cap and rule count only, never rule text; off with `THUMBGATE_NO_TELEMETRY=1`) lets the public funnel count how many installs reach that point.
