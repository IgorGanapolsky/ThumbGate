# Model Specializer steals
Version: v1.0.0 — 2026-12-21

Source: Google Research, "Beyond the bottleneck: Rapid AI prototyping with Model Specializer" (Dec 2026) — simulated evaluations, research preview, not a product claim for ThumbGate.

Five methodological guardrails, implemented in `scripts/model-specializer-auditor.js`:

1. **Auditor veto** — independent verification; every claimed metric must match an execution receipt, any ignored hazard vetoes the run.
2. **Leakage-safe group splits** — dedupe, split by group (patient/claim/document/session), prove zero overlap.
3. **Metric selection** — imbalance ≥20:1 rejects raw accuracy, selects macro-F1.
4. **Baseline keep** — untuned baseline retained whenever tuning does not beat it.
5. **APO vs SFT routing** — prompt optimization for free-form/conflicting/few-example tasks; SFT for structured tasks with enough labels; traditional ML for tabular.

ThumbGate use: eval corpus splits by failure family, rare-class macro-F1 for blocks, baseline gate config must be beaten on held-out data, zero-context verifier holds the veto. Library surface; CLI/MCP wiring is a follow-up, not marketed as shipped.
