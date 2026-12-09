---
"thumbgate": patch
---

Add a Goldfish label audit for the gate golden set: a fresh reviewer labels every golden command blind, and the engine baseline is scored against it (eval:blind-labels). The recorded audit must match the golden set or the test fails.
