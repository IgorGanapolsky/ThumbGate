---
'thumbgate': patch
---

The claim parser reads one sentence at a time, so a claim no longer drags in the sentence before it, and a claim with no verifier is reported as unverifiable and not blocking.
