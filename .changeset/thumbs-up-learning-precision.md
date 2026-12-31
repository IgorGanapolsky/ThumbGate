---
"thumbgate": patch
---

Improve thumbs-up learning precision (Issue #6310): remove template boilerplate and attach skill tags in `patternFromTranscript`, drop template words (`worked`, `approved`, `approach`, `blocked`) from prompt-lesson matching, and use word boundaries in `inferSemanticTags` to eliminate false `entity:Customer` noise.
