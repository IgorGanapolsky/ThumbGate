---
"thumbgate": patch
---

Settings-only hook (#6387): `scripts/hook-pre-tool-use.js` registered on its own now runs the declarative block gates and the security baseline, not only the hard floor, so `rm -rf ~`, `git push --force origin main` and `DROP DATABASE` are denied the same as through `gate-check`. Read-only calls that print a credential ask. When `gate-check` runs beside it (the Claude plugin, or `--with-gate-check`), the hook leaves those gates to `gate-check`. This repo's `.claude/settings.json` now runs both.
