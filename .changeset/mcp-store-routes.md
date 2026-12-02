---
"thumbgate": patch
---

Opt-in store routes for the MCP server. List tags and a project folder in `~/.thumbgate/store-routes.json` (or `THUMBGATE_STORE_ROUTES`), for example `{"routes":[{"tags":["personal"],"projectDir":"/Users/me/personal"}]}`. A `capture_feedback` or tag `search_lessons` call carrying one of those tags then uses that folder's store and project key, instead of whichever repo a hook last touched. Before this, a caller outside the hooked session (a cloud agent using the desktop MCP) could file a lesson in an unrelated repo's store, where its own searches never found it.
