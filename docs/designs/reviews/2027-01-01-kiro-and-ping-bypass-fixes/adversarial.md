---
review: adversarial
reviewer: egm-design
doc: docs/designs/2027-01-01-kiro-and-ping-bypass-fixes.md
doc_sha256: d5a49d38772fcf615cf82051cf97aaeac6abb99b3fc5f55d600c996678305429
reviewer_run: fd16e421-54ec-4c9c-9c06-2cf8d461a8e7
verdict: NO-GO
blockers: 2
---

Adversarial Review Round 4 — `docs/designs/2027-01-01-kiro-and-ping-bypass-fixes.md` (`sha256: d5a49d38772fcf615cf82051cf97aaeac6abb99b3fc5f55d600c996678305429`)

### Findings

1. **Blocker** (`scripts/security-baseline.js:2827-2841`): `isSafeAwkProg` only treated `!prevSig || '[({,;:=!&|?~'.includes(prevSig)` as regex-entry predecessors, allowing `if (1) /"/` or newline `/ "/` to invert `inStr`.
2. **Blocker** (`scripts/kiro-hook-gate.js:103-111, 150-161`): `tokenizeShellWords` did not unwrap `$'...'` / `$"..."` prefixes or strip `\\\r?\n` line continuations.
3. **Major** (`scripts/security-baseline.js:2924`): `commandHeadAfterPrefixes` used `[^\]]*`, missing nested prefix subscripts like `X[a[0]]=1 read GW`.

Blockers: 2
Verdict: NO-GO
