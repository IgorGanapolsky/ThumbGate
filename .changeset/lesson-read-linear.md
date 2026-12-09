---
"thumbgate": patch
---

Make the per-prompt lesson hook read large lesson stores in linear time. Attribution is built once per file instead of once per row, so a 5,000-lesson store drops from about 3.8 s to about 0.17 s per prompt with the same lessons selected.
