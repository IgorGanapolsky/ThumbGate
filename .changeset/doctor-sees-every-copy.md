---
'thumbgate': minor
---
`thumbgate doctor` now lists every copy (hook runtime, global npm, ~/.thumbgate/checkout, Cursor extension) and flags any that differ. `thumbgate self-update --all` fast-forwards a clean checkout, prunes older Cursor extension folders and disables LaunchAgents whose target is gone.
