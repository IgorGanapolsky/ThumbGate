# AI-Native SDLC — ThumbGate mapping
Version: v1.0.0 — 2026-12-20
Source: Claude Academy / Anthropic Applied AI playbook. Code is not the bottleneck; plan/review/test/deploy are. Keep control objectives, change enforcement. Every stage commits an artifact the next stage reads; git is the audit trail.

| Stage | Play | ThumbGate state | Gap closed here |
|---|---|---|---|
| Plan | intent.md | specs in workspace, not repo | intent/ home + TEMPLATE.md |
| Design | spec in one session, policy as skills | COVERS specs, skills | spec.md beside intent, policy at write time |
| Build | plan mode, CLAUDE.md, hooks | CLAUDE.md + hooks exist | plan.md artifact; repeated review finding → CLAUDE.md |
| Test | feedback loop + continuous evals in CI | tests + eval corpus; no config-change eval trigger | agent-evals.yml on CLAUDE.md/.claude/** |
| Deploy | AI PR review (REVIEW.md), hooks as gates, CI/CD tiers | REVIEW.md, claude-code-review, ship-gate | REVIEW passes: bugs/security/compliance; prod gate named |
| Maintain | control bands → intent.md | monitors exist, no bands config | config/bands.yaml + scripts/sdlc-bands.js |

Rules: failing test first for bugs, test files frozen during fix; verification output on PR; eval pass-rate gates config changes; incident → permanent eval; agent acts up to prod gate, never past it; rollback rehearsed single command.
Metrics: leading = time-to-intent, first-pass CI, time-to-first-review, eval pass rate; lagging = rework rate, change-failure rate, escaped defects, DORA.
