---
"thumbgate": patch
---

Hosted connector: Claude can mark its own observation with `givenByPerson: false`, so it stays automated and is not counted as the person's thumb, whatever origin or tags it carries. A person's thumb that repeats an agent's own note is now recorded instead of being dropped as a duplicate.
