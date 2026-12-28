---
"thumbgate": patch
---

Fix P0 dogfooding friction from Claude Enterprise review (AGENT-4497): allow read-only `git config` commands (`--get`, `--list`, `-l`, single-arg lookup, `git config get`) while continuing to block persistence writes, fix `self-protect-config` and non-force-push block reasoning/copy so unrelated regexes and force-push SHA hints never leak, expand natural human `admin override` chat phrasings and mid-sentence `admin override, go ahead` recognition with helpful fallback hints, and label `break-glass` and `unblock` as person-only in CLI help.
