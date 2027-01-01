---
review: adversarial
reviewer: egm-design
doc: docs/designs/2027-01-01-kiro-and-ping-bypass-fixes.md
doc_sha256: 6e4e3c3083d2280e221b6a16129b41aa968c60acb29ac81c5037ca6dd6385ad5
reviewer_run: d4e7101c-645e-4001-8470-917da5f19be9
verdict: NO-GO
blockers: 3
---

Adversarial Review Round 7 — `docs/designs/2027-01-01-kiro-and-ping-bypass-fixes.md` (`sha256: 6e4e3c3083d2280e221b6a16129b41aa968c60acb29ac81c5037ca6dd6385ad5`)

### Findings

1. **Blocker** (`scripts/kiro-hook-gate.js:167-168`): `\$\{[^}#%/:]*[#%/:]` and `assignsKiroVar` (`[^\s;|&]*`) both caused quadratic $\Theta(n^2)$ ReDoS.
2. **Blocker** (`scripts/kiro-hook-gate.js:166,185-196`): `hasHooksOrBareKiro` missed trailing slash `.kiro/`, and `hasLoop` missed `until` and standalone `read`/`mapfile`/`readarray`/`printf -v`.
3. **Blocker** (`scripts/security-baseline.js:2902-2927`): `commandHeadAfterPrefixes` missed `--` and `exec` flags (`-c`, `-l`, `-a`), and `writesTargetVar` missed dynamic `read "$X"` operands.
4. **Major** (`scripts/kiro-hook-gate.js:116-117`): `stripLineContinuations` needed explicit `$'...'` tracking so inner `"` / `$\n'` would not invert `inDouble`/`inSingle`.

Blockers: 3
Verdict: NO-GO
