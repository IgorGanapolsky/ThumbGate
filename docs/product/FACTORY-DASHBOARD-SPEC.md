# Software Factory Dashboard — Spec
Version: v1.0.0 — 2026-12-20

Team-owned production service, defined in code (`thumbgate.yaml`), measured:
- Human steers per task/PR (blocks resolved without a human vs routed).
- Risk rubric: LOW auto-approve with receipt; MEDIUM secondary-agent check;
  HIGH (auth/billing/prod DB/credentials/destructive) mandatory human gate.
- Auto-approved low-risk actions; blocked high-risk actions, by harness.
- Closed loop: post-action revert/error tightens that path/tool risk tier;
  loosening requires human confirmation, never automatic.
- Multi-harness parity: one policy compiles to every harness (policy-compiler.js);
  RLHF lessons sync as proposed rules, human-confirmed before enforcement.
Audit entry: `node scripts/blast-radius-audit.js <repo>` (read-only executive
report; credential contents never read). CLI alias `thumbgate audit` wires to
the same module at packaging time.
