---
"thumbgate": patch
---

The commit secret scan finds a JWT written after `base64,` again when it crosses the 64 KB scan window. Only a data URI too long to carry is skipped, so inline source maps still pass.

The streamed diff now runs git under a Node child that enforces the size cap, with no shell (CodeQL js/command-line-injection and shell-command-injection-from-environment).
