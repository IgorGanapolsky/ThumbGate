---
"thumbgate": patch
---

Close jailbreak and obfuscation bypasses in the pre-tool security baseline: IFS word-splitting, custom IFS, brace expansion, busybox/toybox applets, git -c aliases, base64/hex payloads run by inline code, environment dumps sent through curl/wget substitutions, fullwidth and zero-width lookalikes, and disguised shell tool names are now checked beside the original command.
