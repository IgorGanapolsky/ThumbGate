---
"thumbgate": patch
---

The server now checks at startup (with a throwaway file, never rewriting the store) that its connector sign-in folder can be written, and logs an `oauth_store_unwritable` error with the error code if it cannot, so a folder the server cannot write is seen at deploy time instead of when sign-ins vanish.
