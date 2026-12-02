---
"thumbgate": patch
---

Three smaller fixes from real use. A capture is stamped with the session's own folder (CLAUDE_PROJECT_DIR, or the folder hooks last saw), not the folder the MCP server started in, and a subfolder of an umbrella git repo with no remote (such as ~/workspace) is named by that subfolder ("projects"), not by the umbrella or a stray package.json. A bare thumbs-down keeps the reply it rates as what went wrong instead of an older message ("It ignored a prior instruction: …"). In a folder listed in excluded-stores.txt the status line says "excluded folder" instead of "no human feedback".
