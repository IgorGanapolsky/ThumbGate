---
'thumbgate': patch
---

`thumbgate lesson-consolidate --all-projects` checks every lesson in the store, including old lessons saved before project tracking (no `projectKey`), which the default project-scoped pass never sees. On one real store 781 of 793 lessons were unkeyed, so the pass reported 0 lessons checked.
