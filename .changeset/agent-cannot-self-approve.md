---
'thumbgate': patch
---

Close a self-approval hole: the `approve_protected_action` MCP tool and `POST /v1/gates/protected-approval` now refuse grants that reach ThumbGate's own protection files (gate config, learned-rule stores, hook scripts, agent settings, governance state). Only the person's chat approval can unlock those.
