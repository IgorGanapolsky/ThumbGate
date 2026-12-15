---
"thumbgate": patch
---

Opt-in fail-closed hook shim: with `THUMBGATE_FAIL_MODE=closed`, a missing gate runtime makes `gate-check` exit 2 (Claude Code blocks the tool call) instead of exit 1 (the call runs unchecked). Default stays fail-open until the false-block rate is measured.
