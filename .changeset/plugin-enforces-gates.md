---
"thumbgate": patch
---

Claude Code plugin: hooks/hooks.json now also runs `gate-check`, so a plugin-only install denies the same risky calls (force-push and the rest) as the terminal install instead of enforcing only the hard floor. `thumbgate doctor` now reports the hook as wired when the ThumbGate plugin is enabled, and `/thumbgate-doctor` runs the plugin's own copy of the CLI instead of going through npx, so it no longer needs npm.
