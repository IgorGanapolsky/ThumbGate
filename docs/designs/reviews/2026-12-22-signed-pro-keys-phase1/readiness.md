---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-22-signed-pro-keys-phase1.md
doc_sha256: c0013f2ccd187755a29bbcb3d3db3f88ee85501df4d59d317cb5dcdd480ba6c2
reviewer_run: a20a150b2e94ea918
verdict: GO
blockers: 0
---

# Implementation readiness review (revision 4, final text)

The reviewer read the doc in full, the persona and the standard, and the code the doc names (`scripts/license.js`, `entitlement.js`, `billing.js`, `rate-limiter.js`, `first-block-upsell.js`, `pro-local-dashboard.js`, `statusline-meta.js`, `cloud-setup.js`, `bin/cli.js`, `src/api/server.js`, `adapters/mcp/server-stdio.js`, the three package-size tests). Not verifiable by the reviewer: "0 paying customers", PR 6779 details, "no code requires the `tg_` prefix", and the exact current ceiling numbers.

## Verified

Existing code claims match the repo: the four-step `verifyLicense`, `isLegacyKeyFormat`, `isValidKey`, `entitlement.verifyLicense` not returning `iat`, the unconditional `THUMBGATE_API_KEY` early returns in `isPaidPro` and `defaultExempt`, the checkout call sites passing `entitlementKind`, `rotateApiKey` always minting `tg_`, the global 401 gate at `server.js` 13403 with `/v1/metrics/real` before it, `buildIntakeAlertRateLimitKey`, `maybeSpawnTeamPull()` in `case 'session-start':`, `startStdioServer`, and an unused `validateProKey`. The three new scripts do not exist, matching "new"; the new env variables are unused in the repo.

## Blockers

None. No internal contradictions beyond the Majors below.

## Majors

1. `legacySubscriptionKeys` as defined (store scan of active subscription keys without a marker) is nonzero from day one, because the existing reuse path stamps `entitlementKind = 'subscription'` onto existing active keys and pre-switch keys qualify; define a baseline or count only keys created after the switch or by the new-key branch.
2. The `resolveProKey` change is under-specified: today it reads `THUMBGATE_API_KEY || THUMBGATE_LICENSE`, then the file `key`, then `resolveLicenseToken` (which reads `raw.license || raw.token || raw.key`); adding `THUMBGATE_PRO_KEY` changes legacy behavior, and "never returns the stored token when the file has `tokenFor`" does not name the mechanism.
3. `THUMBGATE_LICENSE_TTL_SECONDS` has no implementation spec (where read, out-of-range handling, which test covers it).
4. The `cloud-setup.js` hook is under-specified (`setupCloud` options `dryRun`, `env`, `home`; sync or detached; timeout; how tests avoid network calls).
5. `pro --refresh` placement relative to `trackEvent('cli_pro_view')` at the top of `pro()`, how new messages interleave with the existing activation output, and switching the `--activate` check to `isActivatableKey` are not stated at the call sites.

## Nits

The memo's "relevant env values" is unlisted; byte ceilings carry no number; the Goals worst-case sentence is muddled; the "one choke point" claim omits `requireEntitlement` and `requirePaidFeature` (advisory only, a phase 2 hazard); route placement names no helper or line; the `legacySubscriptionKeys` scan cost on an unauthenticated route is unstated; the Google sign-in `provisionApiKey` call also mints marker keys; the status paragraph is garbled.

## Verdict

GO. No Blockers. The reviewer asks that Majors 1 to 5 be resolved before or during implementation; Major 1 would otherwise produce a misleading alert. These are carried into implementation as stated decisions: count only keys created by the new-key branch after the switch; `resolveProKey` reads the existing candidates plus `THUMBGATE_PRO_KEY` only when no legacy candidate exists and skips the stored-token fallback for the license file; the TTL override is read once in `license-issuer.js`, honored only under `NODE_ENV=test` and ignored when out of range, with a test; the cloud-setup call is a bounded synchronous call skipped under `dryRun` and stubbed in tests; `pro --refresh` is routed in the dispatcher before `pro()`.
