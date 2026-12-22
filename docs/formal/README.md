# ThumbGate Formal Policy Invariants & Rule Linter (Lean 4)

Standalone, zero-dependency Lean 4 formal verification of ThumbGate's core policy invariants paired with `thumbgate-lint`, a native CLI linter that checks `CLAUDE.md`, `AGENTS.md`, `.cursorrules`, and `.thumbgate/authored-rules.json` for contradictions, shadowed rules, and unguarded prompt-only prohibitions.

## Formally Proved Invariants (`ThumbGate/Invariants.lean`)

All theorems are proved in pure Lean 4 standard library with **zero `sorry`** and **zero custom `axiom`**:

1. `ThumbGate.catastrophic_never_overridden` — No override scope (`timeBoxed`, `dashboardGrant`) or additional authored rule can lower a matching `catastrophicBaseline` `deny` verdict.
2. `ThumbGate.deny_dominates` — Whenever any matching rule emits `deny`, the composed verdict is `deny`.
3. `ThumbGate.authored_rule_monotonic` — Adding an authored rule to a ruleset never weakens the verdict on any command (`evalRules rs ov cmd ≤ evalRules (r :: rs) ov cmd`).
4. `ThumbGate.ledger_retention_non_weakening` — Retaining the strictest historical verdict for a rule in the ledger guarantees the enforced verdict is never weaker than the original authored rule.
5. `ThumbGate.contradiction_witness_sound` — Whenever `detectContradiction r1 r2 = some witness`, both rules genuinely match `witness` and assign conflicting verdicts (`allow` vs `deny`).

## Build & Run

CI rebuilds these proofs and `tests/proofs/gate-core/GateCore.lean` on every pull request that touches them (`.github/workflows/proofs.yml`, job `lean`), and fails if Lean reports a `sorry`.

Requires Lean 4 (`elan`, toolchain pinned in `docs/formal/lean-toolchain`):

```bash
cd docs/formal
lake build
```

Run the compiled native binary (`.lake/build/bin/thumbgate-lint`):

```bash
# Scan CLAUDE.md, AGENTS.md, .cursorrules, .thumbgate/authored-rules.json in cwd
./.lake/build/bin/thumbgate-lint

# Scan specific files with machine-readable JSON output
./.lake/build/bin/thumbgate-lint --json CLAUDE.md AGENTS.md
```

Exit codes:
- `0` — No allow-vs-deny contradictions found.
- `1` — One or more contradictions detected (each with a formally verified witness).
- `2` — Input file not found.

## Pairing With Runtime Enforcement

Linting finds broken or prompt-only rules before an agent runs; **ThumbGate** enforces them at execution time via PreToolUse hooks:

```bash
npx thumbgate
```
