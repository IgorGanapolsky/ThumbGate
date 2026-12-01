---
"thumbgate": patch
---

Two false blocks Cursor hit on 1 Dec: `rm -rf` of a named folder two or more levels under home (for example `~/workspace/old-project`) no longer trips `rm-rf-home-or-root`; home, root and top-level home folders still block. `npx thumbgate unblock secret-path <file> --reason "..."` marks the lines the staged-commit secret scan flagged in one file as a false positive; a new or changed key line in that file, and any private key block, still block.
