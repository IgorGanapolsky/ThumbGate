---
"thumbgate": patch
---

Grok Build: the gates now recognize Grok's tool names, so a hard reset, a home-folder delete and a database drop are denied there, not just a force push. The install command is now `grok plugin install 'IgorGanapolsky/ThumbGate' --trust`; the old subfolder install blocked nothing.
