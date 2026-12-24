---
name: dashboard
description: Open the local HTTP dashboard for the current project in your web browser.
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/bin/cli.js" dashboard:*), Bash(thumbgate-dashboard:*)
---

# Open Dashboard

Open the local HTTP dashboard for the current project in your web browser.

This command wraps existing ThumbGate capability — **no new logic**.

## Instructions

Execute the following command in the project directory to open the browser dashboard scoped to the current repository:

```bash
node "${CLAUDE_PLUGIN_ROOT}/bin/cli.js" dashboard --open
```

Standalone shortcut:

```bash
thumbgate-dashboard
```
