---
"thumbgate": patch
---

Each thumb now carries one `thumbId`, shared by the local log and the hosted copy, so a thumb that exists in both places is counted once and shown once. Older rows without one are matched the way they were before; nothing already stored is changed.
