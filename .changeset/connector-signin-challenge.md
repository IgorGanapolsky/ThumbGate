---
"thumbgate": patch
---

Hosted connector: the 401 sign-in challenge on `/mcp` now carries `error="invalid_token"` and points at the path-suffixed protected-resource document, which is now served at `/.well-known/oauth-protected-resource/mcp` (as Claude's connector docs ask), so Claude can start sign-in reliably.

`/health` now also reports `checks.oauthStore` (whether connector sign-ins are stored durably, how many came back after the last start, and the last write error code), so a deploy that signs connectors out can be seen at once.
