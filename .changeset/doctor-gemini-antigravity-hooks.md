---
"thumbgate": patch
---
`thumbgate doctor` now recognizes ThumbGate hooks configured for Gemini CLI (`~/.gemini/settings.json` `BeforeTool`) and Antigravity (`~/.gemini/config/hooks.json` and workspace `.agents/hooks.json`), reports which agent each detected hook belongs to, and exits 0 when those hooks are wired while keeping Claude Code detection and exit codes unchanged.
