---
"thumbgate": patch
---

Fix `install.sh` under npm 12: npm 12 skips dependency install scripts without an error, which left `better-sqlite3` without its binary. The installer now checks that the native module opens a database and fetches the prebuilt binary when it does not.
