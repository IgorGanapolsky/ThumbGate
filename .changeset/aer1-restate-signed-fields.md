---
"thumbgate": patch
---

AER-1 receipts now restate the schema version and provenance class inside the signed committed bytes, so chains verify under checkers that require both there (Zambo kit checks 9a/9c) as well as under draft-zambo-aer1-26 as written. The standalone verifier still accepts earlier chains.
