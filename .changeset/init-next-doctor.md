---
"thumbgate": patch
---

`thumbgate init` now ends by telling you to run `npx thumbgate doctor` first, which prints `Overall: READY` when the hooks are wired, then the feedback self-test. The README Quick Start already said this; the CLI's own "NEXT" box pointed only at the self-test, so almost nobody ran `doctor`.
