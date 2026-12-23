---
"thumbgate": patch
---
`thumbgate doctor` now shows how much space `~/.thumbgate` uses, broken down into runtime, runtime.prev, desktop and logs, whenever it passes 500 MB (`doctor --disk` shows it at any size). `doctor --clean` removes desktop `.mcpb` bundles older than the current version and the `runtime.prev` rollback copy, the latter only while the active runtime passes the same health check a runtime update must pass; `doctor --clean --dry-run` reports the reclaimable bytes without removing anything.
