---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2027-01-01-kiro-and-ping-bypass-fixes.md
doc_sha256: 80a65f64e3f00a2f42c1fdde34e61c636d14077fcc81cb8156fd05241f1590ef
reviewer_run: d43a6be3-3e49-4883-b67c-cd133ed979c8
verdict: GO
blockers: 0
---

Comprehension Review — `docs/designs/2027-01-01-kiro-and-ping-bypass-fixes.md` (`sha256: 80a65f64e3f00a2f42c1fdde34e61c636d14077fcc81cb8156fd05241f1590ef`)

### Findings

1. **Major** — Overview / The Problem / CUJs / Detailed Implementation Plan: Undefined core domain concepts (`Kiro`, `.kiro/hooks`, `~/.kiro/crew`, `PreToolUse`, `Write`/`Edit` tools) without explaining why `.kiro/hooks` must be protected while `~/.kiro/crew` stays writable.
2. **Major** — Overview / The Problem / CUJ 3: Unexplained `tg-sec-dns-exfiltration` exfiltration mechanism (`ping "$GW"`, DNS encoding of secrets, and why trailing filter file operands on stdin pipelines are dangerous).
3. **Major** — Overview / The Problem / Technical Plan / Alternative B: Undefined internal symbols/fields (`parseShell`, `pipelines`, `nested`, `c.words`, `gwVarOk(v)`, `checkNetwork`, `evaluateSecurityBaseline`, `selfProtectReason`, `SELF_PROTECT_REASON`, `shellNamesKiroHooks(cmd)`, `rawCommand`, `safeGwSub`).
4. **Major** — Technical Plan (`scripts/kiro-hook-gate.js`): Ambiguous rule pairing semantics (how `for f in ~/.kiro/crew/*.key` avoids triggering) and ambiguous name `hasUnescapedKiroTargetIndirection`.
5. **Major** — Non-Goals / Technical Plan (`scripts/security-baseline.js`): Ambiguous `` `${v}=` `` template syntax in backticks and unspecified fail-closed return values (`null` / `false` -> `'deny'`).
6. **Major** — Overview / Goals / Alternatives Considered: Unlinked ticket/PR/commit identifiers (`cbb6176`, `#7280`, `4b2c6b4`, `AGENT-5333`, `#7281`, `5c7c2ce`, `AGENT-5330`, `AGENT-5267`).
7. **Nit** — Goals vs. Overview: Count/list mismatch on Kiro bypass vectors.
8. **Nit** — Goals / Verification Plan / Footer: Unexplained CI script names and undefined acronym `EGM`.

Blockers: 0
Verdict: GO
