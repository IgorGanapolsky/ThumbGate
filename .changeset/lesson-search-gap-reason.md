---
"thumbgate": patch
---

Lesson search now says why it came back empty: nothing stored yet, a category or tag filter removed everything, or lessons exist but none matched the query. The counts cover only lessons the caller may see. Also fixes a leak: a search limited to one user or session could return another scope's lesson through the exact-error lookup, and now skips that lookup.
