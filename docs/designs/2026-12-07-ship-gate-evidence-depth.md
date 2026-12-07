# Ship gate evidence depth

## Terms

Read `docs/ops/ship-pipeline.md` for the pipeline. In short: the **ship gate** (`.github/workflows/ship-gate.yml` running `scripts/ship-policy.js` from `main`) gives each PR a **verdict**: `auto` (merges itself when checks are green and no review thread is open), `human` (labelled `needs-igor`, no auto-merge) or `hold` (draft or `do-not-merge`). It posts one **sticky comment** (`renderReview`). `selectTests` picks **selected** tests for the diff: tests named after a changed file, tests that reference it, tests the PR changes, plus the always-run **baseline** (`policy.fastTests`). **Chosen** = selected minus baseline. A **contract surface** is a file that other code, older installed versions or other people read.

## Problem

An `auto` PR can edit a contract surface (OpenAPI, an adapter, receipt or ledger code, a gate config) when the chosen tests are only unit tests that build fresh inputs. Those tests do not show that an older installed version or a downstream consumer still works. The New Stack, "Anthropic packaged the software factory. Verification is the piece you need to build" (2026-12-05), puts it plainly: review is the cheapest signal, not proof, and automatic approval should widen only as verification deepens. PR 5795 already puts an evidence-depth receipt in the PR body, but the body is written by the author. The gate comment is written from `main` and today says nothing about evidence.

The measure is deliberately modest: depth says what kind of test was chosen (by file name), not whether it exercises an old reader. That is still a useful reviewer signal, and it is why the first release only displays it.

## Goals and non-goals

Goals: show evidence depth in the gate comment on every PR; optionally route a contract-surface PR with thin evidence to `human`. Non-goals: running anything new, judging test quality, per-PR environments, changing any verdict by default.

## Plan

1. **Policy.** Add `evidence` to `config/ship-policy.json`: `mode` (`observe`, shipped value) and `contractPaths` (globs). Only the exact string `enforce` enables a verdict change; anything else, or a missing or malformed block, behaves as `observe`. This policy file is the only source of contract paths.
2. **Classifier (single copy, in `scripts/ship-policy.js`).** `evidenceFor(allFiles, selected, policy, options)` returns `{ depth, contract, chosen, baseline, unit, integration, wouldHold, mode }`, where `contract`, `chosen`, `baseline`, `unit` and `integration` are arrays (counts are `.length`). `unit` and `integration` split `chosen` by name.
   - `allFiles` is every changed filename plus `previous_filename` of renames, including removed files, so a deleted or renamed contract file is seen. `contract` = those matching `contractPaths`.
   - `selected` is the untruncated list from `selectTests` (before the `maxSelectedTests` cut). `baseline` = selected tests in `policy.fastTests`; `chosen` = the rest, kept only if the file exists on the checked-out base (`options.exists`, default `fs.existsSync` under `tests/`), so a PR cannot raise its own depth by adding an empty test.
   - `depth` = `integration` when the basename of a chosen test matches `INTEGRATION_NAME` (`/(e2e|integration|journey|smoke|conformance|proof)/i`), `unit` when other tests are chosen, `none` otherwise. `proof` and `smoke` count because this repo names its end-to-end checks that way.
   - `wouldHold` = `contract.length > 0 && depth !== 'integration'`.
   - The whole function is wrapped. In `observe` an error returns `null` and `main` logs a warning and renders no evidence line, so a bad evidence block can never fail the gate. In `enforce` an error fails closed: it returns `{ error: true, wouldHold: true, mode: 'enforce' }` and `evaluatePr` adds the reason `Evidence depth could not be computed.`, so a computation failure never lets a contract PR through.
3. **Verdict (enforce only).** `evaluatePr(pr, files, policy, extras = {})` takes optional `extras.evidence` (three-argument callers are unchanged). The reason is pushed before `const hardBlock` and the verdict computation. When `mode === 'enforce'` and `wouldHold`, it pushes the reason `Contract surface touched with only <depth> evidence: <files>.` into `reasons` before the existing owner-approval override. So an owner approval of the exact head commit still overrides it, like every other reason, and `hold` is never changed. In `observe` nothing is pushed.
4. **Comment.** `renderReview(result, tests, evidence)` appends `Evidence depth: <depth> (by test file name): <chosen> chosen tests, <baseline> baseline. Contract surface: <files|none>.` and, in `observe` with `wouldHold`, ` Would be sent to a person in enforce mode.` With no evidence argument it prints nothing, so existing callers are unchanged.
5. **main().** In `evaluate`: compute `all` (untruncated) and `tests` (truncated) as today, then `evidence = evidenceFor(allNames, all, policy)`, pass it to `evaluatePr` and `renderReview`, add `evidence` to the `--json` output and `evidence_depth`, `evidence_would_hold` to GITHUB_OUTPUT. The workflow reads only `verdict`, `tests`, `head_sha` and the review file, so nothing else changes. When `evidence` is `null`, the two new GITHUB_OUTPUT keys are written as empty strings.
6. **Receipt.** `scripts/pr-receipt.js` drops its `CONTRACT_PATHS` constant and keeps a thin `classify(changed, tests, policy, options)` export that delegates to `evidenceFor` and accepts `exists`. `buildReceipt` takes an optional `exists`, defaulting to always-true so pure callers and tests stay hermetic; only `receiptForBranch` passes the real check. There is no import cycle: `ship-policy.js` does not require `pr-receipt.js`. The receipt text changes in two intended ways: adapter docs are no longer contract surface, and a test under `tests/e2e/` no longer counts as integration by directory (basename match). A receipt run on a PR branch sees tests the PR adds, so it can show deeper evidence than the gate, which checks files on `main`; the receipt line says "on this branch".
7. **Why a PR cannot loosen the rule.** `ship-gate.yml` checks out the base branch to run `ship-policy.js` and read `config/ship-policy.json`; both files are in `humanReviewPaths`, so changing the mode or the paths needs a reviewed PR.

## Alternatives

- Enforce from day one: rejected; the heuristic is unmeasured, so it ships in observe.
- Coverage reports or test contents for real integration behavior: rejected; needs running tests and is not deterministic offline.
- Receipt in the PR body only: kept (PR 5795) but author-written, so not a control.
- A new workflow or a post-hoc `applyEvidence` that mutates the verdict: rejected; a second comment, and a post-hoc flip would undo an owner approval.

## Accepted trade-offs

- A chosen test that is also in the baseline is not counted (under-counts evidence). Safe direction.
- Editing an existing integration-named test (even with a comment) counts as integration evidence: only the file's existence on `main` is checked, not its content or the diff. The existence check stops only a PR that adds a new empty test. So `enforce` is advisory against an adversarial author; it protects against honest oversight, which is the failure the article describes. The flip threshold therefore measures false holds, not gaming.
- The line prints counts; a chosen test that is also in `fastTests` counts as baseline, so the displayed total can be smaller than the `Tests run by the gate` list.
- `selectTests` lists only top-level `tests/*.test.js`, so tests under `tests/e2e/` count only when the PR changes them.
- `adapters/**/*.js` and `.json` are contract surface; adapter docs are not.

## Files

- `config/ship-policy.json`
- `scripts/ship-policy.js`
- `scripts/pr-receipt.js`
- `tests/ship-policy.test.js`
- `tests/pr-receipt.test.js`
- `docs/ops/ship-pipeline.md`
- `docs/designs/2026-12-07-ship-gate-evidence-depth.md`

## Detailed Implementation Plan

1. `config/ship-policy.json`: `"evidence": { "mode": "observe", "contractPaths": ["openapi/**", "specs/**", "conformance/**", "server.json", "config/gates/**", "adapters/**/*.js", "adapters/**/*.json", "scripts/*receipt*.js", "scripts/*ledger*.js", "src/api/**", "public/openapi*"] }`.
2. `scripts/ship-policy.js`: add `INTEGRATION_NAME`, `normalizeEvidencePolicy(policy)` (mode exact match, `contractPaths` filtered to strings, default empty) and `evidenceFor`. Export `INTEGRATION_NAME`, `evidenceFor`.
3. `evaluatePr`: add the fourth parameter and the enforce reason before the `hardBlock` and owner-approval section.
4. `renderReview`: optional third parameter, line as in Plan 4.
5. `main`: as in Plan 5. `allNames` = `files.flatMap(f => [f.filename, f.previous_filename].filter(Boolean))`; `present` (non-removed) still feeds `selectTests`. Use `all` for depth.
6. `scripts/pr-receipt.js`: `receiptForBranch` calls `selectTests(changed, { ...policy, maxSelectedTests: Infinity })` (the cap lives in `policy`, not in the options argument) and `evidenceFor(changed, selected, policy, { exists })`; `classify` stays as a thin delegating export; `buildReceipt` gains an optional `exists`.
7. Tests in `tests/ship-policy.test.js`: depth none, unit, integration; baseline excluded; a test file absent on base is not counted; a deleted contract file and a rename (`previous_filename`) are seen; observe never adds a reason or changes a verdict; enforce turns `auto` into `human` for a contract file with unit evidence and not for integration evidence; enforce does not change `hold` or `human`; enforce plus `ownerApprovedHead` stays `auto`; malformed policy (`evidence: null`, `mode: "Enforce"`, `contractPaths: "x"`) behaves as observe without throwing; in `enforce` an injected throwing `exists` fails closed with the could-not-compute reason and in `observe` it renders no line; three-argument `evaluatePr` callers are unchanged; null evidence writes empty GITHUB_OUTPUT keys; the review comment shows the line and the would-hold marker; the line is absent when no evidence is passed; truncation: an integration test beyond `maxSelectedTests` still counts.
8. `tests/pr-receipt.test.js`: update for the delegating `classify`, `exists` defaulting to always-true, the `.length`-based counts, and the two intended text changes.
9. Docs: a section in `docs/ops/ship-pipeline.md` with the line, the two modes, how to flip, and the flip threshold below.
10. Verify: `node --test tests/ship-policy.test.js tests/pr-receipt.test.js tests/ship.test.js tests/design-review-gate.test.js tests/package-boundary.test.js`; then `node scripts/ship-policy.js evaluate --pr 5795 --json` (read-only; PR 5795 touches `scripts/ship.js` and `package.json` so expect contract "none"; run on a developer machine it checks tests against the local checkout, so treat the result as indicative; the gate itself checks `main`) and `--pr` of an adapter PR if one is open.

## Rollout and rollback

Ship in `observe`. Measure from the sticky comments and the `evidence` field of `evaluate --json` over the first 30 PRs or 14 days, whichever comes later. Flip to `enforce` in a separate reviewed policy PR only if `wouldHold` is at most 15% of PRs and a hand check of the five latest `wouldHold` PRs finds none that already had real consumer-facing tests. Rollback is `mode: observe` or reverting the PR.
