# Risk tolerance register: pre-committed KRI/KCI pairs per mistake class

> **Implementation status:** Implemented. Evidence checked 2026-12-15: commit 5e5a13d25 names it; code on main cites it; all 4 repo paths it names exist.

Status: revised after adversarial review (Igor, 2 Dec 2026: "take their ideas, improve our system: https://tracker.safer-ai.org/")

## Problem

SaferAI's Frontier Risk Management Tracker rates AI companies on four dimensions (risk identification, risk analysis and evaluation, risk treatment, risk governance). The criteria where even the best company scores lowest are the ones ThumbGate also lacks:

- **2.1 Setting a risk tolerance** in advance, ideally as severity x probability (2.1.1.3: no company meets it).
- **2.2 Operationalizing it as KRI/KCI pairs**: a key risk indicator (a measured signal) paired with the key control indicator that must be in place once the KRI crosses its threshold, plus **2.2.4 a pre-commitment to pause** when the control is not met.
- **1.3.2.3 Prioritising severe and probable risks** rather than treating every risk the same.

ThumbGate measures a lot (scripts/proof-scorecard.js: nine bars, including bar 2 "every thumbs-down has a check"), but every thumbs-down counts the same. A thumbs-down about a leaked secret and one about wording weigh equally in bar 2's percentage, and there is no written rule that says when a mistake class *must* have a blocking check. The working rule today lives in prose only (project memory: "a correction that repeats on 2+ threads becomes a hard rule"). Nothing reports "this class crossed the line and still has no block".

## Plan

Add a read-only report, `thumbgate risk-register` (alias `tolerance`), backed by `scripts/risk-register.js` and a declared tolerance file `config/risk-tolerance.json`.

1. **Mistake classes (risk identification).** Each of the person's thumbs-downs in the window (default 30 days) is put in one or more classes: `command:<key>` from the command lesson-to-check would use (`commandOf`: the recorded command, else the extracted one; proof-scorecard `commandKey`), and `tag:<t>` for each specific tag (proof-scorecard's generic-tag filter, plus any tag carried by more than 20% of thumbs-downs when there are 10 or more, because a tag on everything identifies nothing). Tags named in the critical or high lists are never dropped, and every dropped tag is listed with its count. A thumbs-down with no class is listed as **unclassified**, with its share, so the gap is visible instead of silently excluded (SaferAI 1.1.2: exclusions documented). Duplicate ids count once. A thumbs-down can sit in several classes; the totals say so.
2. **Severity (declared, not inferred).** `config/risk-tolerance.json` lists tag names and command regexes for `critical` and `high`; everything else is `moderate`. A `tag:` class is rated by its own tag only; a `command:` class by its commands only, so a `secret` tag cannot make a harmless build command critical. A user file at `~/.thumbgate/risk-tolerance.json` may extend the lists and lower (never raise) the tolerances. Patterns over 200 characters or with a nested quantifier are rejected with a warning (a heuristic: it misses some shapes), and commands are cut to 500 characters before matching. Command patterns are anchored to the start of a command and matched against the class's own command only: the first command of a chain after leading `cd <dir> &&` steps, which is also what the class key is built from, so `cd /repo && npm test` and `cd /repo && git push --force` are different classes and a commit message cannot match. `--force-with-lease` is not counted as a force push.
3. **KRI.** The number of thumbs-downs in the class within the window (likelihood). Risk score = severity weight (critical 3, high 2, moderate 1) x min(count, 3), range 1 to 9, used only for ordering; ties go to the raw count.
4. **KCI, per thumbs-down.** A thumbs-down is **covered** when an *enabled* lesson check (`lesson-checks.json`, status `enabled`) is linked to its id, or its command matches an enabled check's pattern or a default hard-block gate pattern (`loadGatePatterns`). A check matched by pattern counts only if it applies to the thumbs-down's project (`project-identity` `gateAppliesToProject`, the same scope gates-engine enforces; a check with no recorded project applies everywhere). Linked tests (`lesson-tests.jsonl`) are reported as "tested" but are not a block: they never refuse a call. Lessons and warnings are advice. A class is **controlled** only when every thumbs-down in it is covered; the report shows covered/total.
5. **Tolerance.** `tolerance` gives, per severity, the number of *uncovered* thumbs-downs at which a blocking control is required: critical 1, high 2, moderate 3. A class at or above it is **over tolerance**; otherwise it is **within**.
6. **Risk acceptance.** A class with no possible block (prose mistakes) must not leave `--strict` failing for ever, or people will drop `--strict`. A tolerance file may list `accepted: [{ class, reason, owner, expires }]`; an unexpired acceptance turns over into **accepted**, shown with owner, date and reason. All four fields are required, and an acceptance expiring more than 90 days ahead is ignored with a warning.
7. **Pause pre-commitment.** `--strict` exits 2 when any class is over tolerance, so a session-start hook or CI job can refuse to continue autonomous work until the class has a block or a written acceptance. This change ships the exit code only; it does not wire it into any hook.
8. **Evidence and audit.** Each over-tolerance class lists its feedback ids, newest context (120 chars) and the next step. A 12-character hash of the merged tolerance policy is printed, so a loosened config shows up in review. With no thumbs-downs in the window the report says there is no evidence either way.

Output: text by default, `--json` for machines, `--days N` for the window.

## Alternatives

- **Add a tenth bar to proof-scorecard.** Rejected: the 100-point weights are Igor's (1 Dec 2026) and other threads build on them; changing them moves every historical score.
- **Escalate gates automatically when a class crosses tolerance.** Rejected for now: that is gate logic (design-review policy area) and lesson-to-check already owns promotion with a false-block backtest. The register reports; promotion stays where its safety checks are.
- **Extend lesson-to-check's own report instead of a new command.** Rejected: lesson-to-check works per thumbs-down with a command; the register is per class, includes prose mistakes lesson-to-check cannot see, and adds severity and tolerance, which do not belong in the check generator.
- **Copy SaferAI's 65 criteria as a product scorecard.** Rejected as code: most criteria are about corporate governance. The four-dimension self-assessment is written as a document instead (docs/RISK_MANAGEMENT_SCORECARD.md), with evidence links, on SaferAI's 0/10/25/50/75/90/100 scale.

## Files

- scripts/risk-register.js (new)
- scripts/proof-scorecard.js (export `specificTags`)
- config/risk-tolerance.json (new)
- bin/cli.js (help text and `risk-register` case)
- package.json (ship scripts/risk-register.js)
- .changeset/risk-tolerance-register.md (new)
- tests/risk-register.test.js (new)
- docs/RISK_MANAGEMENT_SCORECARD.md (new)
- docs/designs/2026-12-02-risk-tolerance-register.md (this doc)

None are in the design-review policy's gate-logic, release or billing areas; this review is run because the change sets a new safety rule.

## Detailed Implementation Plan

- `loadTolerance({ repoRoot, userFile, env })`: read the repo config, merge the user file (lists are unioned; each tolerance is `Math.min(repo, user)` and at least 1; acceptances from both). Invalid, oversized or nested-quantifier regexes are dropped and reported in `warnings`. Returns a policy hash.
- `classify(downs, { keepTags })` returns `{ classes: Map<key, downs[]>, unclassified, broadTags: [{ tag, count }] }`.
- `severityOf(key, classDowns, policy)`: tag class by its tag; command class by command regexes.
- `loadControls(stores)`: reads each store's `lesson-checks.json` itself (same file and shape as lesson-to-check `loadChecks`) for enabled checks (id, feedbackId, compiled pattern), and `lesson-tests.jsonl` for the set of tested feedback ids.
- `stripCdPrefix`, `headCommand`, `tagsOf`: leading `cd` steps removed before keying; the head command for severity; tags as strings only (a single string tag is a one-element list; null rows are skipped).
- `coverOf(down, { gates, checks })`: the blocking control for one thumbs-down, or null.
- `buildRegister({ downs, gates, checks, tested, policy, now, days })`: pure; returns `{ windowDays, tolerance, toleranceHash, totals, classes: [{ key, severity, count, covered, threshold, score, status, controls, tested, acceptance, feedbackIds, latest, next }], unclassified: { count, pct, ids }, broadTags }`, sorted over, within, accepted, controlled, then score, then count.
- `main(argv, { env, now, stores, out })`: `listStores` + `loadThumbs` (human thumbs only, as the scorecard does), `loadGatePatterns`, `loadControls`, print, return 2 under `--strict` when over > 0. `bin/cli.js` sets `process.exitCode` from it.
- Tests (node:test, synthetic rows; temp dirs for the tolerance file and one end-to-end store): classing, dedupe and unclassified; broad-tag drop that keeps severe tags; severity from tag vs command without leaking; tolerance per severity; per-thumbs-down coverage by gate, linked check and check pattern; tests not counted as blocks; user file tightens only, rejects bad and nested patterns, honours unexpired acceptances; empty window; strict exit code.

## Accepted trade-offs

- Severity lists are hand-written; a mistake outside them is moderate. The register shows the lists in `--json` so they can be reviewed.
- Tag-only classes can never become "controlled" until a claim or reply check exists. That is the honest state; the way out is an owned, expiring acceptance, not a hidden exemption.
- (Review M5) A class that was over tolerance ages out of the 30-day window without a control being added. A sticky history file was left out to keep this report stateless; the scorecard's repeat-rate bar still sees a mistake that comes back. Revisit if the register gets wired into hooks.
- (Review M5) Rows marked not-counted (`not-counted-feedback.jsonl`) are excluded by `loadThumbs`, exactly as the status line and scorecard do. Showing that count is a follow-up.
- (Review N3) Hard-block gates are read from the repo's `config/gates/default.json`, as proof-scorecard bar 2 does. A default gate disabled locally would still be shown as covering. Shared limitation with bar 2; fixing both together is a follow-up.
