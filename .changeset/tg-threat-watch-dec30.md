---
"thumbgate": patch
---

Denylist the 3 unpatched ByteDance UI-TARS packages (`CVE-2026-81735` / `GHSA-h392-jwjc-v348`) and the 7 fake AI coding CLI npm packages (`codebuff-cli`, `orbitron-tui`, `orbitron-cli`, `agent-free`, `prime-coding-agent`, `replit-agent`, `apex-dev@3.10.47`), and block staging/committing `orbitron.config.json` via `git add`, `git stage`, `git commit`, and `git update-index`. (The declarative `config/gates/default.json` warn gate `mcp-http-missing-host-protection` is tracked separately because agent edits to `config/gates/` are blocked by `self-protect-config`.)
