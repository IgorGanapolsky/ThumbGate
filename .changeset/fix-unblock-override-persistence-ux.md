---
"thumbgate": patch
---

Align `skills/thumbgate-unblock/SKILL.md` with `tg-sec-agent-self-unblock`, allow read-only `thumbgate unblock` invocations (`--help`, `--dry-run`, `--all`, `--days`), include the exact `override <gate> for 1h: <reason>` command in overridable denies, unify active override expiry display and once-per-session override notices, default `thumbgate unblock` counts to 7 days with redacted last refused command, and allow pure deletion/comment edits on shell startup files (`~/.zshenv`, `~/.zshrc`).
