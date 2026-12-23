---
"thumbgate": patch
---
Gemini CLI, ForgeCode and Cursor: `thumbgate init` now installs the same launcher Claude Code gets. Without it their hooks asked npm for this exact version, and a version released only on GitHub is not there, so on a fresh install the hook failed and Gemini CLI ran the command anyway. If the launcher cannot be installed, setup now says so, exits with an error and adds no hooks.
