---
"thumbgate": patch
---

Updating from 1.104.0 or older with the installer now protects Gemini CLI without running `thumbgate init` again. Those releases wrote Gemini hooks that Gemini CLI never ran. The installer now finishes the update itself: it brings the hook runtime to the new version and replaces the old Gemini hooks. If you update with 1.104.0's own `thumbgate update` instead, Gemini CLI is not protected until the next ThumbGate command, so run `thumbgate version` afterwards. The protection starts with your next Gemini CLI session. Turn the repair off with `THUMBGATE_DISABLE_GOOGLE_SELF_HEAL=1`.
