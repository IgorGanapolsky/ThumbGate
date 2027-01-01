---
review: adversarial
reviewer: egm-design
doc: docs/designs/2027-01-01-kiro-and-ping-bypass-fixes.md
doc_sha256: d376923dce3fb252b37c0498db812a6b8366c7c323449b7180427bf732fdacb4
reviewer_run: f169a9e3-963e-4d39-9163-a020cb052f69
verdict: NO-GO
blockers: 5
---

Adversarial Review Round 6 — `docs/designs/2027-01-01-kiro-and-ping-bypass-fixes.md` (`sha256: d376923dce3fb252b37c0498db812a6b8366c7c323449b7180427bf732fdacb4`)

### Findings

1. **Blocker** (`scripts/security-baseline.js:2902-2916`): `commandHeadAfterPrefixes` omitted `do` (loop bodies) and prefix flags like `command -p` / `time -p`.
2. **Blocker** (`scripts/security-baseline.js:2882`): `parseFilterArgs` treated `-W` on `awk`/`gawk` as zero-argument (`gawk -W 'exec=/tmp/evil'`).
3. **Blocker** (`scripts/kiro-hook-gate.js:153`): `\$\{[^}]*[#%/:]` risked $O(n^2)$ polynomial ReDoS on repeated unclosed `${`.
4. **Blocker** (`scripts/kiro-hook-gate.js:94-142`): Missed `\\\r?\n` between `$` and `'`/`"` plus `\Uxxxxxxxx` escapes in `$'...'`.
5. **Blocker** (`scripts/kiro-hook-gate.js:174`): Loop-bound `.kiro/crew` bypassed via `D=.; for p in ~/.kiro/crew; do rm -rf "$p/$D$D/h*ks"; done`.

Blockers: 5
Verdict: NO-GO
