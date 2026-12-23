---
"thumbgate": patch
---

Prevent false-positive denies on standalone `--help`/`-h`/`--version` screens and read-only commands (`wc`, `ls`, `cat`, `grep`) in `stateful-helper-script-bypass` and `memory-high-risk-default-deny`, isolate unit-test and temp-dir block fixtures away from `~/.thumbgate/blocks.log`, and stop re-printing foresight lines after session compaction (`source === 'compact'`).
