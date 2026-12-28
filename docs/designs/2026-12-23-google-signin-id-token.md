# Google sign-in with an ID token, no client secret

Status: written by the implementing session. The design-review gate (`config/design-review-policy.json`) does not list `src/api/server.js`, so no Goldfish stamp is required or claimed; reviewers should read this as an ordinary design note.

## Problem

thumbgate.ai Google sign-in fails for everyone ("401 deleted_client"): the old web client is deleted. A replacement client exists, but the authorization-code flow also needs its client secret, and agents do not handle secrets and the owner does not want manual steps.

## Plan

The ID-token flow is the default whenever `GOOGLE_CLIENT_ID` is set. The old authorization-code flow runs only with an explicit `GOOGLE_SIGNIN_FLOW=code` plus a secret, because a stale secret for the deleted client is still saved in production and must not switch the flow. `GET /v1/cloud/sso/authorize?provider=google` redirects to Google with `response_type=id_token`, `response_mode=form_post`, `scope=openid email`, the existing single-use `state` and its per-login `nonce`. Google's OpenID Connect reference lists `id_token` and `form_post` as supported. Google POSTs `state` and `id_token` to the already-registered redirect URI `/v1/cloud/sso/callback?provider=google`, handled by a new `POST` branch (GET code flow unchanged).

Checks, in order: state cookie equals posted state (double submit; cookie is `SameSite=None; Secure; HttpOnly` for this flow because Google's POST is cross-site), state is consumed once and unexpired, Google `error` ends the login, then `verifyGoogleIdToken` checks RS256 signature against Google's JWKS, `aud` equals the client ID, `iss` is Google, `exp` is in the future, `nonce` equals the one bound to the state (new, optional parameter), and `email_verified`. The session is then created by the same `completeSsoSessionAndRedirect` as before, keyed by email, so existing users land in the same account. `next` goes through `safeNextPath` as before. No Google script is loaded, so the Content-Security-Policy is unchanged (it never governs Google's POST to us).

## Alternatives

- Sign in with Google button (GIS script, redirect mode): needs `https://accounts.google.com/gsi/client` in `script-src`, a JavaScript origin on the client, and the `g_csrf_token` cookie; more surface for the same result.
- Wait for the client secret: blocked by the no-manual-steps rule.
- Implicit flow with `token`: access tokens in URLs; not needed.

## Files

- `src/api/server.js`: authorize branch, `handleGoogleIdTokenCallback`, nonce check in `verifyGoogleIdToken`.
- `tests/sso-google-id-token-no-secret.test.js`: valid, forged, expired, wrong audience, wrong issuer, wrong and missing nonce, unverified email, replay, missing or wrong state cookie, Google error, off-site `next`, secret-set flow unchanged.
- `.changeset/google-signin-id-token-no-secret.md`.

## Accepted trade-offs

- State is held in memory (as for Apple and the code flow), so a restart mid-login fails that login once.
- The Google client must list the callback as an authorized redirect URI (already done for this client); no JavaScript origin is needed.
