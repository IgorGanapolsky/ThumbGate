---
"thumbgate": patch
---

`thumbgate capture --feedback=down` now attaches the last command the hook recorded (or `--command`), so a CLI thumbs-down builds a gate that matches the command instead of the typed words.
