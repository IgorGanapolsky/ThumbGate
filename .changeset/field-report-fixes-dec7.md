---
"thumbgate": patch
---

Fix four field-report bugs: thumbs-down warnings no longer claim a call is held when it runs; probe-storm ignores ThumbGate's own advisories and read-only calls; lessons are not attached to read-only commands and health-check reads with a harmless header are not egress; a person's feedback is never pruned by the contradiction check. Adds a field-report replay suite that is a required check before npm publish.
