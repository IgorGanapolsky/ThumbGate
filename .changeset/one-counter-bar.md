---
"thumbgate": patch
---

The status bar now counts every thumb in the project's own feedback store, whatever project key a capture stamped on it. On 1 Dec one `~/workspace/projects` store held thumbs under four keys (an MCP server started in `/`, the parent folder, a nested repo, the folder itself) and the bar counted one. A typed thumb stays a thumb after distillation rewrites its context, the agent's capture of the same thumb seconds later is not counted twice, captures with no explicit cwd take the key of the project whose store they land in, and `feedback_stats` returns the bar's own totals (tested to match).
