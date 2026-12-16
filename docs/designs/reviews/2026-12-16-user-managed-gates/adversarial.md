---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-16-user-managed-gates.md
doc_sha256: 239f630f3cf01740acdb5debf5c590fdb1e3dbbd8f83dbcebfa3713cf32af195
reviewer_run: ae4e8c234f507074f
verdict: GO
blockers: 0
---

# Adversarial design review (round 3, fresh subagent)

History. Round 1 (run ad1074396ed7c122b, doc hash be3fef2b...) was NO-GO: Blocker B1 (user rules mapped to project scope with no projectKey, so inert); Majors on a user block shadowed by a built-in warn gate, the person-only claim resting on a heuristic TTY check, incomplete self-protect patterns, a wrong ReDoS claim, a match-everything blocklist that was easy to evade, preview and engine regex differences, and ordering with free-tier room. All were resolved in the next draft. Round 2 (run a0ef79f6e6cdf13f0, doc hash 3eca2517...) was NO-GO: one Blocker (a user block at the front of the list plus allow-once or disable-rule in the override layer could allow a hard block matched behind it) and Majors on global rules never loading, `unassigned` keys and dashboard project selection, a narrow agent-deny boundary, overstated regex mitigation, and `mcp__*` never matching. Resolved in the draft this run reviewed: user ids are never-overridable, rules are project-only, creation refuses `unassigned`, mutators need an actor, a head-and-tail match window, exact tool names.

Round 3 (this run, doc hash 239f630f...): the reviewer verified against the code that the round-2 Blocker is resolved (`neverOverridable` is used by `grantAllowOnce`, `disableRule` and `applyPersonOverrides`, and the engine's own owner override demotes only the named gate), that global rules are an explicit non-goal, that `mcp__*` wildcards are refused, and that the exact-string compile, preview self-hit handling and `rule-change` consumer tests are in the text. `scripts/security-baseline.js` could not be read past a grep context (secret-detection gate; not worked around), so the coverage of the wrapper and `node -e` deny is unverified by the reviewer.

Blockers: none.

Majors (all resolved in the final doc, hash 1aa76881...):

- M1: a built-in warn gate matching first would silently downgrade a user block; the old rationale for rejecting front placement was stale. Resolved: block rules go to the front, warn rules to the end; tests cover the full run and the blocking-floor pass; Alternatives rewritten.
- M2: the 10,000-character window is an evasion for block rules and runtime cost was not matched to validation; fail mode unstated. Resolved: head and last 10,000 characters, the middle-of-payload limit is disclosed in Accepted trade-offs, validation runs at the same size, the doc states it does not change hook timeout behaviour and relies on validation for the budget.
- M3: dashboard project selection versus the server's feedback directory. Resolved: create, edit and delete are accepted only when the selected key equals the store's own project key; mismatch test added.

Nits (addressed in the final doc or at implementation): unblock text, `actor` is not authentication, the existing substring deny catches `rules preview --pattern "terraform"` (rules deny rewritten to match the subcommand word), `rule-preview.js` added to Files, custom hint text, no clearing of the block set on `configPath` loads, clear message for remote-less projects.

Verdict: GO. No Blocker.
