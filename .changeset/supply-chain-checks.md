---
"thumbgate": patch
---

Supply-chain checks (#6351): deny PowerShell download-and-run (iwr | iex), plain-HTTP gem sources and re-uploads of package names from public malware reports; ask on lockfile bypass flags, ignore-scripts false, cargo installs from git, bunx/uvx/pnpm dlx of unvetted tools, separator-swap typosquats (cross_env) and two-edit typosquats of long names. pip names are normalized per PEP 503 so scikit_learn is not flagged. Checks are local: no network lookups.
