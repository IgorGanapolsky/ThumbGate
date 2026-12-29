---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-28-retroactive-6633-6759.md
doc_sha256: 53f4ba216b2f2e9c03b61bcd3aca6a97dc954ad4ed0a2fa4e148bb771355f506
reviewer_run: d7890f70-81ae-4613-935d-9e0627394b1a
verdict: GO
blockers: 0
---

# Round-3 Goldfish Review — Comprehension (`egm-comprehension`)

**Target Document:** `docs/designs/2026-12-28-retroactive-6633-6759.md` (`doc_sha256: 53f4ba216b2f2e9c03b61bcd3aca6a97dc954ad4ed0a2fa4e148bb771355f506`)

## What this proposes

This document specifies a retroactive design review and hardening remediation (closing GitHub Issue `#6634`) for two changes that previously merged to `main` without a stamped Elephant-Goldfish design audit: disabled Stripe webhook endpoint pruning in `scripts/rotate-stripe-webhook-secret.js` (PR `#6633`) and read-only causal gate attribution ("Gate Blame v0") in `scripts/gate-blame.js` (PR `#6759`). For Stripe rotation, it defines an allowlist-scoped pruning step that deletes only already-disabled ThumbGate and legacy `rlhf-feedback-loop` endpoints before creating a replacement, adds bounded pagination and HTTP/CLI timeouts, scopes endpoint rollback strictly to `STRIPE_WEBHOOK_SECRET` persistence failure (never deleting the replacement if the `STRIPE_WEBHOOK_SECRET_ROTATED_AT` variable write fails afterward), treats `404` idempotently, and exposes 16-slot quota visibility in `--audit` and `dryRun`. For Gate Blame v0, it specifies pure library functions and data contracts that explain a denied/warned `PreToolUse` event by linking chronologically bounded explicit-`gateId` and behavior-tagged feedback (excluding mismatched explicit `gateId`s and coarse `tool:*` tags), correlating bounded same-session overrides, replacing backtracking command regexes with linear-time token scanners, redacting secrets before truncation, and rendering a newline-safe summary capped at 8 physical lines. It also updates both unit test suites to construct synthetic secret fixtures dynamically so ThumbGate's static `secret-exfiltration` hook does not block test-file reads.

## How the existing system works, per this document

ThumbGate enforces pre-action hooks (`PreToolUse`) on AI coding agent tool calls and uses the Elephant-Goldfish Model (configured in `config/design-review-policy.json`) to require three stateless independent reviews before 20+ line edits to `billing`, `gate-logic`, or `release` files. For billing secret hygiene, `scripts/rotate-stripe-webhook-secret.js` runs in GitHub Actions to list live Stripe webhook endpoints, create a new endpoint subscribed to four checkout/subscription events, store `STRIPE_WEBHOOK_SECRET` and `STRIPE_WEBHOOK_SECRET_ROTATED_AT` in GitHub Actions via the `gh` CLI (prior to Railway redeployment via `.github/workflows/deploy-railway.yml`), and disable old endpoints; because Stripe counts disabled endpoints toward its 16-endpoint live account cap and prior rotations never deleted disabled endpoints, repeated rotations plus retired `rlhf-feedback-loop` endpoints could exhaust the quota. Separately, gate decisions and agent overrides are logged in local JSONL audit trails (e.g., `scripts/override-audit.js`), while user thumbs-up/thumbs-down signals are recorded by `scripts/kiro-thumbs-loop.js` (using behavior tags like `cmd:git-push`, `tool:<name>`) and `scripts/feedback-loop.js` (using domain tags like `security`, `git`, `filesystem` without a top-level `gateId`), and secrets across scripts are scrubbed via `scripts/secret-redaction.js#redactSecrets`.

---

## Findings

### Finding 1
1. **Severity**: Major
2. **Affected Scope**: `## Risks & Mitigations` — Risk 4 (line 151) vs `## Technical Plan (Architecture)` Execution Flow (lines 111–119) and `## Critical User Journeys (CUJs)` CUJ 1 (lines 51–57)
3. **Discrepancy Description & Rationale**: Risk 4 is titled **"Step 4 partial failure, concurrent rotations, or hung I/O"** and refers twice to *"Step 4 failures"* as disabling one of multiple old endpoints failing after `we_new` is live. In the Execution Flow diagram (lines 115–117), however, **Step 4** is `setGithubVariable(STRIPE_WEBHOOK_SECRET_ROTATED_AT = timestamp)` (whose failure is caught and rethrown at Step 6, covered in Risk 2), whereas disabling prior enabled endpoints (`replacementCandidates`) is **Step 5** (and **Step 6** in CUJ 1). Line 122 correctly refers to disabling `replacementCandidates` as Step 5. This stale step reference creates a direct internal contradiction in the failure-mode documentation.

### Finding 2
1. **Severity**: Major
2. **Affected Scope**: `## Technical Plan (Architecture)` — Part B Input Table (line 129) and `tsOf(record)` (line 135)
3. **Discrepancy Description & Rationale**: `tsOf(record)` specifies accepting `>=10`-digit numeric epoch strings (noting *"so 4-digit years like `'2026'` go to `Date.parse`"*) alongside finite numbers and `Date.parse`-able ISO strings, while `windowMs` (`2_592_000_000` ms), `overrideWindowMs` (`3_600_000` ms), and `Date.parse` all operate in **milliseconds**. In Unix timestamps, 10-digit values (e.g., `'1735400000'`) represent **Unix seconds** (years 2001–2286), whereas Unix milliseconds are **13 digits** (`'1735400000000'`). The specification does not state whether 10-digit numeric strings are interpreted literally as milliseconds (putting `'1735400000'` in January 1970 and silently failing 30-day window checks against ISO timestamps) or scaled by `1000` to milliseconds, nor why the cutoff is `>=10` instead of `>=13` if only milliseconds are supported.

### Finding 3
1. **Severity**: Major
2. **Affected Scope**: `## Critical User Journeys (CUJs)` CUJ 1 (lines 54–55), `## Technical Plan (Architecture)` Part A Constants/Inputs (lines 80–83) & Execution Flow (lines 114–116), and `## Detailed Implementation Plan` (line 198)
3. **Discrepancy Description & Rationale**: Line 83 defines `rotateStripeWebhookSecret(options)` as taking flat callbacks `setGithubSecret` and `setGithubVariable` (matching `listWebhookEndpoints`, `createWebhookEndpoint`, etc.), yet CUJ 1 (lines 54–55), the Execution Flow diagram (lines 114, 116), and the Detailed Implementation Plan (line 198) invoke `await github.setGithubSecret(...)` and `await github.setGithubVariable(...)` on an undefined `github` object without explaining whether `github` is an internal helper namespace or an option property. Additionally, while `FIXED_GH_BINARIES`, `resolveGhBinary()`, and `runGh()` (30s timeout) are specified, the document never states how `setGithubSecret` passes `endpoint.secret` and `githubToken` to `gh` (e.g., stdin vs CLI argv and `GH_TOKEN` env), leaving a material secret-handling detail unstated for a fresh reader.

### Finding 4
1. **Severity**: Major
2. **Affected Scope**: `## Critical User Journeys (CUJs)` CUJ 1 Step 7 (line 57) and `## Technical Plan (Architecture)` Part A CLI Contract & `summarizeWebhookEndpoints` (lines 86–87, 99, 109)
3. **Discrepancy Description & Rationale**: Several public JSON output fields and schemas in Part A are named without defining their types, shapes, or computation rules:
   - **`healthy`** in `--audit` / `summarizeWebhookEndpoints` (lines 86, 99) is never defined.
   - **`capRemaining`** (lines 33, 57, 86, 99, 109) does not state its formula (`Math.max(0, 16 - totalEndpoints)`) and the quota constant `16` is omitted from the Constants list.
   - **Array element shapes** are incomplete for `matchingEnabledEndpoints` and the five endpoint arrays in `--audit`.
   - **`--disable-legacy [--dry-run]`** (line 87) states only *"prints JSON"* without defining its output schema or underlying function name.

### Finding 5
1. **Severity**: Major
2. **Affected Scope**: `## Technical Plan (Architecture)` — Part B Input Table (line 130), `hasGitPushCommand` (line 137), `resolveGateBehaviorTags` (line 138), and `gateBlame` (line 139)
3. **Discrepancy Description & Rationale**: Three matching rules in Gate Blame v0 are left partially implicit: positive `'tagged'` match predicate (and empty/whitespace `f.gateId` handling), `GATE_BEHAVIOR_TAGS` boundary character rules and `non-`/`pre-` exclusion scope, and `hasGitPushCommand` handling of boolean global flags and `--flag=value` tokens.

### Finding 6–9 (Nits)
- Inline glosses for `scripts/deploy-policy.js`, `scripts/billing.js`, and `Antigravity CTO`.
- Minor wording polish in `renderGateBlame` (exact literal `"none linked"` text, retained-window phrasing, 7 vs 8 line cap explanation), `chain.timestamp` resolution chain, `sessionId` phrasing, case sensitivity of `decision`/`signal`, `assertLiveStripeKey` when `requireLive === false`, `isLegacyEndpointUrl` parse fallback, and Step 5 `404` omission / error precedence.

---

## Summary & Verdict

- **Blockers:** 0
- **Majors:** 5
- **Nits:** 4

**Verdict: GO** (0 Blockers)
