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

Exact shapes and text, so nothing is left to the implementer. Four phases; each leaves `npm run test:ship-pipeline` and the package-boundary tests green. `scripts/pr-receipt.js` is not touched until phase 3, so its tests stay valid through phases 1 and 2.

**Shapes.** `ROOT` stays private to `ship-policy.js`. `fileList(files)` formats a list as backticked, joined by `', '`, at most 5, then ` and N more`; empty gives `none`.

- `evidenceFor(allFiles, selected, policy = loadPolicy(), options = {})` returns `{ depth, contract, chosen, baseline, unit, integration, wouldHold, mode }` (arrays except `depth`, `wouldHold`, `mode`). `options.exists(p)` defaults to `fs.existsSync(path.join(ROOT, p))`. `normalizeEvidencePolicy(policy)` runs before the try block, so `mode` is known when the computation fails; it never throws and accepts a null or non-object `policy`.
- Fail-closed value (enforce only): `{ error: true, wouldHold: true, mode: 'enforce', depth: 'unknown', contract: [], chosen: [], baseline: [], unit: [], integration: [] }`. Observe error: `null`. Everywhere below, check `evidence && evidence.error` first.
- `evaluatePr(pr, files, policy = loadPolicy(), extras = {})`. In enforce with `extras.evidence.wouldHold`, push (before `const hardBlock`): error case `Evidence depth could not be computed.`; otherwise `Contract surface touched with only ${depth} evidence: ${fileList(contract)}.`
- `renderReview(result, tests, evidence)`: after the `Tests run by the gate` line and before the `_Policy` footer, with no line at all when `evidence` is null or undefined: normal `Evidence depth: ${depth} (by test file name): ${chosen.length} chosen tests, ${baseline.length} baseline. Contract surface: ${fileList(contract)}.`, plus ` Would be sent to a person in enforce mode.` when `mode === 'observe' && wouldHold`; error case `Evidence depth: could not be computed.`
- `buildEvaluation(pr, files, policy, options = {})` (`options.selectTests` and `options.exists` are injectable; `exists` is forwarded to `evidenceFor`) is a new pure helper (no `gh`, no files written) used by `main`. It returns `{ result, tests, evidence, outputs }`. Steps: `present` = the `filename` strings of files whose `status !== 'removed'` (what `selectTests` takes); `all = (options.selectTests || selectTests)(present, { ...policy, maxSelectedTests: Infinity })`; `tests = all.slice(0, policy.maxSelectedTests || all.length)`; `allNames` = every `filename` and `previous_filename`; `evidence = evidenceFor(allNames, all, policy, { exists: options.exists })`; `result = evaluatePr(pr, files, policy, { evidence })`; then, as today, push the truncation warning onto `result.warnings` when `all.length > tests.length`. `outputs` = `{ verdict, tests: tests.join(' '), head_sha: pr.headSha, evidence_depth, evidence_would_hold }`, where the two new values are `''` for null evidence, `'unknown'` and `'true'` for the error value, otherwise the depth and `String(wouldHold)`. `main` calls `fetchPr`, `buildEvaluation`, writes the review file and GITHUB_OUTPUT, and prints `{ ...result, tests, evidence }` for `--json`.
- Receipt: `classify(changed, tests, policy = loadPolicy(), options = {})` returns `evidenceFor(changed, tests, policy, options)`. `buildReceipt({ changed, tests, baseline, exists })` builds `policy = { ...loadPolicy(), fastTests: baseline || loadPolicy().fastTests }` and calls `evidenceFor(changed, tests, policy, { exists: exists || (() => true) })`. `receiptForBranch` passes no `exists`, so the default checks the local checkout, which has the PR's tests (hence "on this branch"). Receipt first bullet: `- **Evidence depth: ${depth}** (by test file name, on this branch). ${chosen.length} test file(s) chosen for this diff (${unit.length} unit, ${integration.length} integration or end-to-end), plus ${baseline.length} always-run baseline, across ${changed.length} changed file(s).` Contract and not-verified bullets keep today's wording, but file lists use `fileList` (so the cap reads ` and N more`, with no comma). The receipt forces `mode: 'observe'` in the policy it passes, so it never shows the fail-closed value; if `evidenceFor` returns `null`, `buildReceipt` returns `## Verification receipt\n\n- Evidence depth could not be computed here. See the ship gate comment.` and `scripts/ship.js` still falls back to "See commit messages" if the module itself throws. `CONTRACT_PATHS` leaves the exports; a repo search finds no other user.

**Phase 1: policy and classifier (additive).**
1. `config/ship-policy.json`: add `"evidence": { "mode": "observe", "contractPaths": ["openapi/**", "specs/**", "conformance/**", "server.json", "config/gates/**", "adapters/**/*.js", "adapters/**/*.json", "scripts/*receipt*.js", "scripts/*ledger*.js", "src/api/**", "public/openapi*"] }`.
2. `scripts/ship-policy.js`: add `INTEGRATION_NAME` (`/(e2e|integration|journey|smoke|conformance|proof)/i`, applied to the basename), `normalizeEvidencePolicy` (mode is `enforce` only on the exact string; `contractPaths` filtered to strings; default empty), `fileList` and `evidenceFor`; export `INTEGRATION_NAME`, `evidenceFor`, `fileList`.
3. Tests in `tests/ship-policy.test.js`: depth none, unit, integration; baseline excluded; a test file absent on base not counted (injected `exists`); a deleted contract file and a rename via `previous_filename` seen; malformed policy (`evidence: null`, `mode: "Enforce"`, `contractPaths: "x"`) behaves as observe without throwing; an injected throwing `exists` (the `selected` list must hold at least one non-baseline test so `exists` is called) returns `null` in observe and the fail-closed value in enforce.

**Phase 2: verdict, comment, main.**
4. `evaluatePr`, `renderReview`, `buildEvaluation` and `main` as in Shapes.
5. Tests: observe never adds a reason or changes a verdict; enforce turns `auto` into `human` for a contract file with unit evidence and not for integration evidence; enforce leaves `hold` and `human` alone; enforce plus `ownerApprovedHead` stays `auto`; the enforce error value gives the could-not-compute reason; three-argument `evaluatePr` callers are unchanged; the review text for observe-with-wouldHold, enforce, error, and null evidence (no line); `buildEvaluation` with a stub `selectTests` returning 70 tests with an integration-named test at index 65 and `exists: () => true` gives depth `integration` (truncation) and the truncation warning after the other warnings; null evidence gives empty output values.

**Phase 3: receipt migration.**
6. `scripts/pr-receipt.js` as in Shapes (remove its constant, `INTEGRATION_NAME` copy and own classifier; keep the exported names `classify`, `buildReceipt`, `receiptForBranch`, markers and `wrapReceipt`/`refreshReceipt`).
7. `tests/pr-receipt.test.js`: `buildReceipt` calls rely on its always-true default; the `classify(['scripts/foo.js'], tests)` call at line 21 must pass `{ exists: () => true }` because its fixture tests are not on disk; assert the new first-bullet text, the `.length` counts, that adapter docs and `tests/e2e/` directory names no longer count, and the unchanged refresh behavior.

**Phase 4: docs and verification.**
8. `docs/ops/ship-pipeline.md`: append `## Evidence depth in the gate comment` with the line, the two modes, how to flip, and the flip threshold.
9. Run `node --test tests/ship-policy.test.js tests/pr-receipt.test.js tests/ship.test.js tests/design-review-gate.test.js tests/package-boundary.test.js`, then `node scripts/ship-policy.js evaluate --pr 5795 --json` (read-only). Expect the `evidence` field with `depth` and `contract: []` (PR 5795 touches `scripts/ship.js` and `package.json`). Run on a developer machine it checks tests against the local checkout, so treat the result as indicative; the gate itself checks `main`.

## Rollout and rollback

Ship in `observe`. Measure from the sticky comments and the `evidence` field of `evaluate --json` over the first 30 PRs or 14 days, whichever comes later. Flip to `enforce` in a separate reviewed policy PR only if `wouldHold` is at most 15% of PRs and a hand check of the five latest `wouldHold` PRs finds none that already had real consumer-facing tests. Rollback is `mode: observe` or reverting the PR.

<!-- design-review
verdict: GO
doc_sha256: b1c798a94cb7cc783ea5d4b661beda3cf50c9eec02b838c8928023d8cc3c7c8c
author_run: session_01XTbxEZA6pzLvd2jmM3ozWA
stamped_at: 2026-12-07T16:55:35Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-07-ship-gate-evidence-depth/comprehension.md
report_sha256 comprehension: 3668a22ff3943f93611cf95b853184a4fb7ae3abfc04243a40e22c1c29bb5209
review adversarial: docs/designs/reviews/2026-12-07-ship-gate-evidence-depth/adversarial.md
report_sha256 adversarial: f2386d8eadc437707140568d3f635deff4f3118cf49376e955ccf54091d2ba63
review readiness: docs/designs/reviews/2026-12-07-ship-gate-evidence-depth/readiness.md
report_sha256 readiness: f8e0bdf3a2859af41b30859ec8592359eae135bee50ba63e58d8e80e8a954cd4
-->
