---
"thumbgate": minor
---

`thumbgate update` finds how ThumbGate was installed and updates it that way (plugin, installer, global), with `--check`, `--version` to roll back and `--channel stable` for releases a day old. Session start prints a once-a-day "newer version available" line, the status line sees channel releases, `install.sh` takes `--version` and `--channel stable`, a CI check keeps package.json, plugin.json and marketplace.json versions equal, and /install explains turning on plugin auto-update.
