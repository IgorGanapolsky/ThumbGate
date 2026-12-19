---
"thumbgate": patch
---

Fix all 7 findings from the 2026-12-19 ThumbGate audit: align `thumbgate-unblock` skill/CLI/baseline for read-only and `--dry-run` flows; fix `"admin override, go ahead"` session/cwd/plugin-hook matching and concrete `override <gateId> for 1h: <reason>` deny hint; unify CLI/chat/dashboard override expiry rendering in `thumbgate unblock`; tighten recurring-pattern scope filtering, per-session dedupe, disabled-gate warning dedupe, `~/.local/bin` chmod handling, and 400-byte per-call context budget reported in `thumbgate doctor`; preserve explicit `whatWentWrong`/`whatToChange` in feedback distillation without binding unrelated read commands and gate promotions with `rule-preview`; default `thumbgate unblock` to a 7-day window with `--all` and redacted last-refused command; allow pure deletions and comment-only edits in shell startup files under `tg-sec-persistence`.
