---
"thumbgate": patch
---
Antigravity CLI: checks learned from a thumbs-down now apply there. Antigravity starts the hook in the folder that holds `hooks.json`, not in the project, so ThumbGate looked for the project's learned checks in the wrong place and found none. Built-in checks were not affected.
