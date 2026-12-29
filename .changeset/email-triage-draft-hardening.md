---
"thumbgate": patch
---

Harden `generate_draft` and `generate_social_draft` in `src/mcp/email-triage-server/index.js` against CRLF header injection, path traversal, symlink/file overwrite, and oversized/NUL payloads (closes #7190, #7191, #7192, #7193).
