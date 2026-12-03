---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-03-probe-storm.md
doc_sha256: 8c5ed3d398fea9a1f4b25de32bf59bfb9ac403d8169142a5bc23c8e88a5708fc
reviewer_run: subagent:ac7c9f17c060b0517
verdict: GO
blockers: 0
---

# Adversarial review (Goldfish, design critic), round 1 on draft 1

Verdict: GO, no blockers in the doc. Default install cannot block (gateBlocks false without strict/opt-in); not
self-amplifying (own id dropped); line survives both budgets; module fails open.

Major
- M1. Draft wiring in gate-check-core had no try around require/observe; a throw makes cli.js print an allow and could
  drop a default hard-block deny. Fix: wrap require/observe/apply, test with a throwing module.
- M2. Thresholds will fire on ordinary sessions: token-shunt warns on every large untargeted Read, any second warning
  meets the two-gate rule. Fix: count only security-relevant fires (exclude hygiene/cost gates), backtest, numeric
  promotion bar.
- M3. "Sees every fire" is false: withWarnings drops token-shunt/license warnings on deny; early returns skip observe;
  `ask` not parsed; Claude Agent SDK adapter and MCP server call runAsync directly and get no probe-storm. Fix: count
  ask, list uncovered surfaces as limits.
- M4. Strict mode (THUMBGATE_STRICT_ENFORCEMENT, set by Hermes CLI) would turn on blocking with no evidence. Fix:
  require explicit THUMBGATE_HARD_BLOCK_GATES=probe-storm.

Nit
- N1 unsalted hash (use per-install HMAC key); N2 doc/draft mismatches (hash separator, sessionId arg, message text,
  untagged deny counted as gate "deny"); N3 cooldown bound overstated; N4 cost/state growth, trim all sessions;
  N5 explain why not reuse warn-budget's per-session counts; N6 systemReminder mirror fields not updated;
  N7 cite where RateBurst is opt-in.

Resolution: see draft 3.
