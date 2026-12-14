---
"thumbgate": patch
---

The Markdown version of site pages now strips HTML comments, scripts, navigation and tags until nothing is left to strip, so nested markup cannot rebuild a tag from the leftovers. Clears five CodeQL "incomplete multi-character sanitization" alerts.
