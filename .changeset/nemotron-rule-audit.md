---
"thumbgate": minor
---

`thumbgate rule-audit --send` now uses NVIDIA Nemotron on build.nvidia.com when `NVIDIA_API_KEY` is set (SubQ and a custom endpoint still win), so the audit runs on a free developer key. The key is read from the environment only. Dry run stays the default.
