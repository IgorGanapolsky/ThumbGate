> **Implementation status:** Abandoned with its design (2026-11-25-rule-lock-and-pin.md): never built.
> Archived to docs/archive/designs/ on 2026-12-15 as a record of what was proposed, not a description of shipped behavior.

EGM verdict: NO-GO (open blockers: 1)
EGM plugin: google/elephant-goldfish-model@d306fb1

# Goldfish review: Rule lock and pin (proposal, not built)

## Scope

Retroactive review, 2026-12-01, by a fresh-context Goldfish using the design critic persona and the feature spec standard. Read: this doc, `loadGatesConfig`, `stableCanonicalStringify`, `actionApprovalDigest`, `computeExecutableHash` and the `executable_hash` match in `scripts/gates-engine.js`, `scripts/audit-trail.js`, the gate fields in `config/gates/default.json`. The doc is a proposal and says no code is written, so this judges the design only. This file is a retroactive review. It is not a GO stamp for ThumbGate's design-review gate (`scripts/design-review-gate.js`).

## Drift

- `scripts/rule-lock.js`, `tests/rule-lock.test.js`, `thumbgate rules lock`, `.thumbgate/rules.lock.json`, `THUMBGATE_RULE_LOCK`, `rule-lock-mismatch`: not built.
- Existing facts the doc cites: match, but every line number has moved. `computeExecutableHash` is now `scripts/gates-engine.js:79`, `loadGatesConfig` `:631`, `stableCanonicalStringify` `:931`, `actionApprovalDigest` `:939`, the `executable_hash` check `:3546`. `catalogHash` is still recorded and never compared (`scripts/audit-trail.js:264`).
- No fetch in `loadGatesConfig`: matches.

## Critic findings

- Blocker: REQ-02 fingerprints only `pattern`, `action` and `severity`. Gates also carry `unless`, `when`, `toolNames`, `adminOverride`, `executable_hash`, `protectedGlobs`, `scopeMode` and more (`config/gates/default.json`). Adding `unless` or narrowing `toolNames` turns a gate off without changing the fingerprint, which defeats REQ-01. Step 1 hashes the whole gate list, so the doc also contradicts itself. Fingerprint every field that affects matching.
- Major: in `flag` mode an agent can run `thumbgate rules lock` through Bash and re-bless its own edit. "Run by a person in a terminal" is not something the design can verify; say how a person is told apart.
- Major: `enforce` denies only Bash, Write and Edit. Other writing tools (MultiEdit, NotebookEdit, MCP file writers, other harnesses' shell tool names) are not covered.
- Major: step 3 lets ThumbGate's own writer refresh the lock for the auto-promoted file. Any agent that can trigger promotion (feedback tools) changes gates with no flag. State which callers may do that.
- Nit: the idea source paragraph is not needed to judge the design.

## Verdict reason

The problem is real and the opt-in, flag-by-default shape is a sensible small step with honest alternatives. But the fingerprint as specified in REQ-02 misses the fields that most easily weaken a gate, so the lock would report "unchanged" for exactly the edits it exists to catch. Fix REQ-02 before building.
