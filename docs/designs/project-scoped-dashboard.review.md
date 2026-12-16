> **Implementation status:** Implemented. Evidence checked 2026-12-15: all 7 repo paths it names exist.

EGM verdict: GO (open blockers: 0)
EGM plugin: google/elephant-goldfish-model@d306fb1

# Goldfish review: Project-scoped dashboard

## Scope

Retroactive review and drift check, 2026-12-01, by a fresh-context Goldfish using the design critic persona and the feature spec standard. Read: this doc including the 2026-11-14 amendment, the prior review, `scripts/project-identity.js`, `scripts/project-catalog.js`, `scripts/project-evidence.js`, `scripts/migrate-project-scope.js`, the `project`/`projectDir` handling in `src/api/server.js`, `scripts/gates-engine.js`. This file is a retroactive review. It is not a GO stamp for ThumbGate's design-review gate (`scripts/design-review-gate.js`).

## Prior review

[docs/reviews/egm-project-scoped-dashboard-2026-11-13.md](../reviews/egm-project-scoped-dashboard-2026-11-13.md) (pre-build design review, implementation reviews, historical attribution revision).

## Drift

- `scripts/project-identity.js`, `projectForRecord`, `accountAttribution`, `readProjectRows`, `buildProjectCatalog`, `migrateProjectScope`: matches.
- Opaque `project` selector, filesystem input moved to `projectDir` (prior Blocker): matches (`src/api/server.js:1209`).
- Live git lookup with fixed argv, no shell, bounded timeout: matches (`scripts/project-identity.js:56`).
- Amendment: paths never attribute, no label-to-repo map, unscoped generated gates keep enforcing: matches (`scripts/project-identity.js:233`, `:247`; `scripts/gates-engine.js:664`; `scripts/migrate-project-scope.js:138`).
- Body text on `path_remote_current` and `scope_mapping` as attribution: differs, as the amendment intends.
- Path probe module: still built and its report still collected (`scripts/project-catalog.js:106-111`, `scripts/migrate-project-scope.js:176`), but the resolver never uses its result.
- `ambiguous_alias` reason: not built; ambiguity is reported as `ambiguous_source_id` and `conflicting_*` (`scripts/project-identity.js:221-239`).

## Critic findings

- Major: about 100 lines of the body still describe the superseded path and alias rules as authorized. A reader must reach the amendment at the end to learn they are void. Strike or fold them.
- Major: `scripts/project-evidence.js` is dead weight under the amendment yet is still wired in and shipped; remove it or document why it stays.
- Nit: reason names differ from the doc (`ambiguous_alias` versus `ambiguous_source_id`).
- Nit: the hosted receipt shows 38,551 of 38,651 rows Unassigned; the doc is honest about it, but project views of hosted history will be mostly empty.
- Nit: signed-in production verification is still listed as outstanding.

## Verdict reason

The shipped code follows the amended design, the prior Blocker is resolved, and the amendment chose the safer rule (no attribution from present-day paths). The remaining issues are document hygiene and leftover code, not unsafe behaviour.
