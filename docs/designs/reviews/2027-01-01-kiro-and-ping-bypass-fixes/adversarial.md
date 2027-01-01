---
review: adversarial
reviewer: egm-design
doc: docs/designs/2027-01-01-kiro-and-ping-bypass-fixes.md
doc_sha256: 8d524cd47514424f83eaa3b13bcdcc312e30332a774774d6ae33da6092b566ca
reviewer_run: 43f2bc1f-18e7-48a2-8682-322776e6dd8c
verdict: NO-GO
blockers: 2
---

Adversarial Review Round 3 — `docs/designs/2027-01-01-kiro-and-ping-bypass-fixes.md` (`sha256: 8d524cd47514424f83eaa3b13bcdcc312e30332a774774d6ae33da6092b566ca`)

### Findings

1. **Blocker** (`scripts/kiro-hook-gate.js:109, 151-156`): Direct backslash obfuscation inside `.kiro` (`rm -rf .ki\ro/hooks`, `rm -rf .k\iro/hooks`) bypassed `shellNamesKiroHooks` because line 153 matched `\.kiro` against raw `words` before backslash unescaping.
2. **Blocker** (`scripts/security-baseline.js:2822-2842`): `isSafeAwkProg` did not ignore `#` line comments, allowing `# "` to invert `inStr`/`inRegex` tracking (`awk '# "\nBEGIN{ print "id" | "sh" }\n# "'`).
3. **Major** (`scripts/security-baseline.js:2943-2947`): `hasParamExpansionAssign` stopped at the first `]`, missing nested subscripts (`${GW[a[0]]:=...}`).
4. **Major** (`scripts/kiro-hook-gate.js:142`): `\bwhile\b[\s\S]*?\bread\b` risked polynomial backtracking (`O(n^2)`).

Blockers: 2
Verdict: NO-GO
