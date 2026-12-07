---
'thumbgate': patch
---

The background version check is quiet now. When the installed runtime is already on the latest release, one small conditional request to npm's public `latest` page answers "unchanged" and nothing else starts: no npm process, no install lookups. Only a changed release (or one still cooling down) runs the full check. The Claude app usage bar also reads the public version at most every 30 minutes instead of every 5.
