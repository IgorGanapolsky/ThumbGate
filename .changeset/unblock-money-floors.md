---
"thumbgate": patch
---

`thumbgate unblock` now refuses the money, outbound-send and other never-demoted gates (financial-control, outbound-email-send, ...), and its status marks them as hard blocks instead of suggesting an override. An override written straight to the store no longer touches them either.
