---
"thumbgate": patch
---

Warn (outside strict mode, never block) when an agent writes an AI-instruction rule file (`.cursor/rules`, `.windsurf/rules`, `.github/copilot-instructions.md`, `.github/instructions`) or runs `gh secret set` or `gh variable set`.

Strict mode (`THUMBGATE_STRICT_ENFORCEMENT=1` or live governance mode) now asks on every repeat of a matching high-risk warning, not only the first in a session.
