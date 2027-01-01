---
review: adversarial
reviewer: egm-design
doc: docs/designs/2027-01-01-kiro-and-ping-bypass-fixes.md
doc_sha256: 80a65f64e3f00a2f42c1fdde34e61c636d14077fcc81cb8156fd05241f1590ef
reviewer_run: 0e61d85f-651f-4371-b149-757c952afdbb
verdict: NO-GO
blockers: 3
---

Adversarial Review Round 1 — `docs/designs/2027-01-01-kiro-and-ping-bypass-fixes.md` (`sha256: 80a65f64e3f00a2f42c1fdde34e61c636d14077fcc81cb8156fd05241f1590ef`)

### Findings

1. **Blocker** (`scripts/security-baseline.js:2866-2885`, doc lines 64-67): `writesTargetVar` / `gwVarOk` miss array element assignment `GW[0]=...`, attached `printf -v"$X"`, arithmetic `(( GW = ... ))` / `let "GW = ..."`, and `unset` + `${GW:=...}`.
2. **Blocker** (`scripts/security-baseline.js:2760-2779, 2849-2853`, doc line 67): `sedScriptUnsafe` skips addressed `1s/.*/id/e`, `/gateway/e id`, `{w /tmp/out}`, and spaceless `r/etc/passwd` / `w/tmp/out`; `awk` check allows variable/parenthesized command pipes (`print "id" | c`). Need positive `sed` script allowlist and strict `awk` pipe/redirection denial.
3. **Blocker** (`scripts/kiro-hook-gate.js:94-128, 136-143`, doc lines 59-62): `hasUnescapedKiroTargetIndirection` runs on raw `cmd` before dequoting (missing `.ki""ro/crew` / `.ki\ro/crew`), `SHELL_MUTATION_RE` misses `> "$K"` redirections to an indirect variable, `D=.; rm -rf "$K/$D$D/h*ks"` evades variable+`..` checks, and piped shell regex misses `sh <<< '...'` / `sh -c`.
4. **Major** (doc lines 40-43, 85-88; `scripts/kiro-hook-gate.js:103-109`): Missing explicit `Risks & Mitigations` section; CUJ 1 misses that `env -C "$HOME/.kiro/crew" ...` is blocked by `hasVarOrSub`; `while :; do read ...` misses `\bwhile\b[^\n;|&]*\bread\b`.
5. **Major** (`scripts/security-baseline.js:2855-2860`): `safeGwSub` blocks `^-[fb]$` / `^--(?:file|batch)(?:=|$)` but misses single-dash `-batch` (`ip -batch hosts route`) and attached `-bhosts` / `-fethers`; `\.[a-z]{2,}\b` risks false positive on `awk '/default\.gw/'`.
6. **Nit** (`scripts/kiro-hook-gate.js:103-105`, doc lines 4, 109-110): `env -C /tmp rm foo && touch ~/.kiro/crew/bar` over-blocks unrelated `env -C`; doc marked `Proposed` while listing post-implementation counts.

Blockers: 3
Verdict: NO-GO
