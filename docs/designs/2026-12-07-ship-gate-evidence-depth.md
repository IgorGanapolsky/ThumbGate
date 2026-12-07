# Ship gate evidence depth

## Problem

The ship gate (`scripts/ship-policy.js`) decides whether a PR may merge without a person from its size, author, paths and check state. It never asks how much evidence stands behind the change. A PR that edits a contract surface (an OpenAPI file, an adapter, receipt or ledger code, a gate config) can be called routine and merge on green when the only tests selected for it are unit tests that load fresh payloads. Unit tests do not show that an older installed version or a downstream consumer still works. The New Stack's 2026-12-05 piece on Claude Ship makes the same point: review is the cheapest signal, not proof, and automatic approval should widen only as verification gets deeper. Reviewers who cannot keep up have no quick way to see which green PRs rest on thin evidence.

## Goals and non-goals

Goals: show evidence depth in the gate's sticky comment on every PR; optionally hold auto-merge when a contract surface has less than integration evidence. Non-goals: running anything new, judging test quality, per-PR environments, changing any rule by default.

## Plan

1. Policy: add an `evidence` object to `config/ship-policy.json` with `mode` (`observe` or `enforce`, shipped as `observe`) and `contractPaths` (globs).
2. `scripts/ship-policy.js` gets `evidenceFor(changed, tests, policy)` returning `{ depth, contract, chosen, baseline }`. `chosen` is the selected tests minus `policy.fastTests`. Depth is `integration` when a chosen test name matches `/(e2e|integration|journey|smoke|conformance|proof)/i`, `unit` when other tests are chosen, else `none`. `contract` is the changed files matching `contractPaths`.
3. `renderReview(result, tests, evidence)` appends one line: `Evidence depth: <depth> (by test file name), <n> chosen tests, contract surface: <files|none>.` In `observe` mode that is all.
4. `applyEvidence(result, evidence, policy)`: in `enforce` mode only, when `result.verdict === 'auto'`, `contract.length > 0` and `depth !== 'integration'`, set the verdict to `human` and push the reason `Contract surface touched with only <depth> evidence: <files>.` It never changes `hold` or `human`, never loosens anything, and does nothing in `observe` or when `evidence` is missing from the policy.
5. `main()` `evaluate` computes the evidence from the same tests it already selects, calls `applyEvidence`, and passes the evidence to `renderReview`. The JSON output gains an `evidence` field.
6. `scripts/pr-receipt.js` reads `contractPaths` from the policy (falling back to its own constant) so the PR body receipt and the gate agree, and calls the shared classifier.
7. The gate already reads the policy and this script from `main`, so a PR cannot change its own evidence rule. Switching to `enforce` is a one-line change to `config/ship-policy.json`, itself a human-review path.

## Alternatives

- Enforce from day one: rejected. The depth is a name heuristic, so we first measure how often it fires on real PRs (observe) before it can hold a merge.
- Parse coverage reports or test contents for real integration behavior: rejected for now, needs running tests and is not deterministic offline.
- Put the line only in the PR body receipt (already shipped in PR 5795): kept, but the body is written by the author; the gate comment is written by the gate from main.
- A new workflow instead of editing `ship-policy.js`: rejected, a second place to read the policy and a second comment on every PR.

## Files

- `config/ship-policy.json` (add `evidence`)
- `scripts/ship-policy.js` (evidenceFor, applyEvidence, renderReview, main)
- `scripts/pr-receipt.js` (read contractPaths from policy, share the classifier)
- `tests/ship-policy.test.js` (new cases)
- `tests/pr-receipt.test.js` (keep passing)
- `docs/ops/ship-pipeline.md` (document the line and the mode switch)
- `docs/designs/2026-12-07-ship-gate-evidence-depth.md` (this doc)

## Detailed Implementation Plan

1. `config/ship-policy.json`: add `"evidence": { "mode": "observe", "contractPaths": ["openapi/**", "specs/**", "conformance/**", "server.json", "config/gates/**", "adapters/**", "scripts/*receipt*.js", "scripts/*ledger*.js", "src/api/**", "public/openapi*"] }`. Same list as the current constant in `scripts/pr-receipt.js`.
2. `scripts/ship-policy.js`: add `INTEGRATION_NAME` regex and `evidenceFor`. It reads `policy.evidence` (absent means `{ mode: 'observe', contractPaths: [] }`, so old policy files behave as before). Use `matchesAny` for globs. Export `evidenceFor` and `applyEvidence`.
3. `applyEvidence` returns the same result object, mutated only as in Plan step 4, and records `result.evidence = evidence`.
4. `renderReview` takes an optional third argument; when absent it prints no evidence line (existing callers and tests unchanged).
5. `main` evaluate: after `tests` is computed, `const evidence = evidenceFor(present, tests, policy); applyEvidence(result, evidence, policy);` before writing the review and the `verdict` output.
6. `scripts/pr-receipt.js`: `classify(changed, tests, paths)` takes the paths; `receiptForBranch` passes `policy.evidence.contractPaths` when present. `buildReceipt` unchanged in output.
7. Tests in `tests/ship-policy.test.js`: depth none/unit/integration; baseline excluded; observe never changes a verdict; enforce turns auto into human only with a contract file and depth below integration; enforce leaves hold and human alone; missing `evidence` key behaves as observe; the review comment contains the evidence line.
8. Docs: a short section in `docs/ops/ship-pipeline.md` naming the line, the two modes and how to flip.
9. Verify: `node --test tests/ship-policy.test.js tests/pr-receipt.test.js tests/ship.test.js tests/design-review-gate.test.js`, then run `node scripts/ship-policy.js evaluate --pr <number> --json` against a real merged PR (read-only) to see the line.

## Risks

- Name heuristic mislabels depth. The line says "by test file name" and `observe` is the default, so no merge changes.
- `adapters/**` is broad; in `enforce` mode it could hold more PRs than wanted. Measured in `observe` first; the list is policy, not code.
- The gate comment grows by one line; the sticky-comment marker and structure are unchanged.

## Rollout and rollback

Ship in `observe`. After a week of real PRs, count how many would have been held (`evidence.contract` non-empty and depth below integration) and decide on `enforce` in a separate policy PR. Rollback is reverting the PR or setting `mode` to `observe`.
