---
"thumbgate": patch
---

The streamed commit-scan diff runs git under a Node child that enforces the size cap, with no shell (CodeQL js/command-line-injection and shell-command-injection-from-environment).
