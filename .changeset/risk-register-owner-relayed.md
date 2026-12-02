---
"thumbgate": patch
---

`thumbgate risk-register` counts corrections the owner relayed through an agent (tagged `owner-relayed` on an `ownerCorrections` route) like any other thumbs-down, and rates them by their mistake tag: provenance tags (`owner-relayed`, `claude-ai-project`, `igor-rules`) no longer form mistake classes of their own.
