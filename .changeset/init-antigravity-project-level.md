---
"thumbgate": patch
---
`thumbgate init --agent antigravity --project` now writes workspace-level Antigravity hooks to `<repo>/.agents/hooks.json` without touching `~/.gemini` or `~/.thumbgate` hooks. Default `thumbgate init --agent antigravity` (without `--project`) continues writing user-level `~/.gemini/config/hooks.json` unchanged.
