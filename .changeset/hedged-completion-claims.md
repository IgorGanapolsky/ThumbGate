---
"thumbgate": patch
---

The Stop-time anti-claim hook now also holds hedged completion wording ("should now work", "should be fixed", "probably fixed", "I'm confident", "looks correct now") when no check ran in the same turn. These are the same unchecked claims as "fixed" or "verified", in softer words. A test, curl or `gh` call in the turn still silences the hook. Idea taken from the rationalization tables in obra/superpowers (MIT), not copied text.
