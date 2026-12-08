---
"thumbgate": patch
---

A plan change never deletes learned rules. Free now stores every rule it learns (it used to rotate the oldest out past 10) and enforces the first 3; upgrading to Pro enforces all of them again with nothing to relearn. The file keeps a safety bound of 200 rules, and stale rules still expire after the rule TTL.
