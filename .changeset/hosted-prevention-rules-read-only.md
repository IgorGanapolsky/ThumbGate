---
"thumbgate": patch
---

The hosted connector's `prevention_rules` tool now only builds the rules text and writes no file, so it is served as read-only and Claude no longer treats it as a destructive tool. `capture_feedback` stays destructive because a repeat can rewrite an earlier lesson.
