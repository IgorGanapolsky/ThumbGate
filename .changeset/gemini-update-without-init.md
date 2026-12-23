---
"thumbgate": patch
---

Updating from 1.104.0 or older now protects Gemini CLI without running `thumbgate init` again. Those releases wrote Gemini hooks that Gemini CLI never ran. The installer and `thumbgate update` now finish the update themselves: they bring the hook runtime to the new version and replace the old Gemini hooks. The MCP server, `thumbgate version`, `thumbgate stats` and another agent's session start do the same if the installer was not used. Turn it off with `THUMBGATE_DISABLE_GOOGLE_SELF_HEAL=1`.
