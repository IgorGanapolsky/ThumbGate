---
"thumbgate": patch
---

Chat override: "admin override" now finds the newest block even when it was recorded without a session id and older blocks carry the session, instead of answering that the latest block is hours old. Blocks of another session are still never used.
