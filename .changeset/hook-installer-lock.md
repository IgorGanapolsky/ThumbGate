---
"thumbgate": patch
---

Two hooks that start at the same moment on a machine without the ThumbGate runtime now always install it once. On Ubuntu 26.04 both could install, because that system's `mkdir`, which the hook script used as its lock, can report success to two callers at once.
