---
"thumbgate": patch
---

`thumbgate init` now downloads the hook runtime itself. Before, the first hook did it, which took longer than Cursor's 10-second limit on a new machine and could block every shell command for an hour.
