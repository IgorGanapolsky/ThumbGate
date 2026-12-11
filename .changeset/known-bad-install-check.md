---
"thumbgate": minor
---

Opt-in known-bad install warning: with `THUMBGATE_ADVISORY_INSTALLS=1`, a shell install of a package version on your local advisory list (`.thumbgate/advisories.json`) draws a warning. `thumbgate advisories sync` builds that list from `package-lock.json` using OSV; it is the only step that uses the network, and it sends package names and versions only. The gate never blocks and never calls out.
