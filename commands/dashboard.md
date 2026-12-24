---
name: dashboard
description: Open the local HTTP dashboard for the current project in your web browser.
allowed-tools: Bash(node:*), Bash(thumbgate dashboard:*), Bash(thumbgate-dashboard:*)
---

# Open Dashboard

Open the local HTTP dashboard for the current project in your web browser.

This command wraps existing ThumbGate capability — **no new logic**.

## Instructions

Execute the following command in the project directory to open the browser dashboard scoped to the current repository:

```bash
node "${CLAUDE_PLUGIN_ROOT}/bin/cli.js" dashboard --open
```

(That path is this plugin's own copy, so the dashboard matches the installed version. If `${CLAUDE_PLUGIN_ROOT}` shows up unexpanded, you are not running the plugin: use `thumbgate dashboard --open`.)

Standalone shortcut:

```bash
thumbgate-dashboard
```
