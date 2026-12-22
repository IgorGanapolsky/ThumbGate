---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-22-signed-pro-keys-phase1.md
doc_sha256: f34f50fcfa07c9edf3928704dd1b61ae51e7d87211ff13707627979904e661af
reviewer_run: a04fe9e02d5f0aaad
verdict: GO
blockers: 0
---

# Design critic review (revision 3)

Code read by the reviewer: `scripts/license.js`, `entitlement.js`, `billing.js`, `rate-limiter.js`, `pro-local-dashboard.js`, `statusline-links.js`, `statusline-meta.js`, `first-block-upsell.js`, `src/api/server.js`, `bin/cli.js`, `adapters/mcp/server-stdio.js`, the public keyset, and other consumers. Nothing was changed.

## Standard compliance

Problem, goals and non-goals, architecture, alternatives and risks are present; the alternatives rule is met and "enforce by default now" is honestly called the strongest alternative. Missing: an alternative that binds the token to the key inside the signed payload, and an abuse budget for the refresh route beyond the limiter numbers.

## Blockers

Factual errors that are Blockers: none. Design-level Blockers: none. Nothing, if implemented as written, weakens today's security or is impossible to build.

## Majors

1. A signed token exported as `THUMBGATE_API_KEY` stays Pro: `resolveProKey` has a third fallback that can return a stored signed token as `key`, and `startLocalProDashboard` and `launchLocalServer` export it as `THUMBGATE_API_KEY` to a long-lived dashboard process. `isPaidPro` defers only for marker keys. Recommendation: `resolveProKey` returns null at once with no fall-through for a marker key; never export a signed token as the API key; verify any three-part token value with expiry in the `isPaidPro` and `defaultExempt` early returns; test with an expired file token and a running dashboard.
2. Near-miss marker strings (uppercase hex, trailing whitespace, wrong length, `tg_s_X` edited to `tg_X`) fall to legacy Pro. Recommendation: classify by prefix (`startsWith('tg_s_')` is never legacy) and trim env values. Value statement: the CLI prints `THUMBGATE_API_KEY=<your-key>` and `isPaidPro` accepts any non-empty value, so phase 1 stops only a buyer who never tries it (a scope point the doc already states).
3. The reuse path leaves the headline attack open for anyone with a prior active key (credit-pack, admin-provisioned, session-restore, Marketplace and email-entitlement keys); several callers pass no `entitlementKind`. Recommendation: define `legacySubscriptionKeys` as a store scan, not an in-memory count, and state which flows can create an active key before a subscription.
4. Downgrade: a cancelled buyer can run an older ThumbGate release that treats marker keys as legacy; say plainly this is a one-line bypass.
5. The 600 per minute global limiter lets a cheap flood of well-shaped keys lock out every marker buyer's renewals; alerting is unowned and counters reset on deploy; the store parse is already cached. Recommendation: drop the global counter.
6. Clock skew over one day makes a client reject its own fresh token (`exp - now <= 691200`). Recommendation: add skew tolerance and print a clear message.
7. Public-key sequencing: installs on the first release but not the one that ships the new public key cannot verify tokens. Recommendation: say "update thumbgate" when a received token fails local verification and sequence adoption.
8. Renewal has no trigger inside processes that run more than about 7 days; consider a throttled attempt from the memo expiry check, or accept and document.
9. The trial ordering is process, not code; a guard in the checkout builder is suggested.
10. CI and cloud buyers have no workable path, and the doc contradicts itself on whether `cloud-setup.js` skips the refresh in CI.
11. Rollout steps 2 to 4 depend on the follow-up PR that ships the new public key.
12. The alert plumbing (a number on the unauthenticated, in-memory metrics route) has no named reader.

Factual errors that are not Blockers: the IP helper at `server.js` ~7025 is `buildIntakeAlertRateLimitKey`, which returns a hash and already falls back to the socket peer; the Files list contradicts the Plan on the reuse path; webhook call sites pass no `plan` or `tier`, so tier is always `pro` for checkout keys and row 7 is mostly dead for subscriptions; the effective-key definition omits `THUMBGATE_LICENSE`.

Nits: `THUMBGATE_LICENSE_API_URL` under `NODE_ENV=test` can redirect a bearer key; `pro --refresh` must return before the dashboard fallthrough; the memo must key on home directory and env; `requireEntitlement` stays advisory and uses lenient token rules (phase 2 needs one verifier); delete the stored token on a definitive 401; the 5-second window and mtime key are redundant; the Client section is dense; support bundles must not copy the license file.

## Verdict

GO. No Blockers. The reviewer asked that the Majors be addressed in the doc before the client commit is written. (Revision 4 addresses them: no-fall-through `resolveProKey`, prefix-based marker classification, store-scan metric, skew tolerance, no global limiter, `getTrustedClientIp`, 401 deletes the token, host override removed, CI and cloud path stated, and the remaining items listed under Accepted trade-offs.)
