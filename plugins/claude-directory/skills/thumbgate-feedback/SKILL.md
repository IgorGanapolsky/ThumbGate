---
name: thumbgate-feedback
description: Record a specific thumbs-up or thumbs-down in hosted ThumbGate only when the user explicitly asks to save it. Use thumbgate-guard for a requested prevention rule.
---

# Save feedback

1. A reaction by itself is ambiguous. Ask what the user wants saved and whether to send it to hosted ThumbGate. Stop before calling a tool until the user has supplied a specific reason and requested storage.
2. Use only a short, sanitized statement the user supplies for this purpose. If it needs redaction, ask for a replacement. Never extract or send chat content, Claude memory, files, tool inputs, identifiers, personal data or secrets.
3. Explain that ThumbGate stores the submitted feedback and can create lessons and rules from it. Show the exact fields and obtain confirmation before sending them to https://thumbgate.ai/mcp.
4. Call `capture_feedback` once. Send only `signal`, `context` and the fields for the selected signal. Use `whatWentWrong` and `whatToChange` for `down`, or `whatWorked` for `up`.
5. Report saved feedback only if the response confirms acceptance. If the outcome is uncertain, do not retry automatically. A feedback receipt alone proves neither rule promotion nor local enforcement.

For example, a user might ask to save “Verify the deployed version before announcing a release.” Ask which check was missed before preparing negative feedback.
