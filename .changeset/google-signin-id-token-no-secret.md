---
"thumbgate": patch
---

Google sign-in works with only the public client ID. When no client secret is configured, `/v1/cloud/sso/authorize?provider=google` asks Google for a signed ID token (form POST) and the new `POST /v1/cloud/sso/callback` verifies signature, audience, issuer, expiry and nonce, plus the single-use state and its cookie. With a client secret set, the authorization-code flow is unchanged. Apple sign-in is untouched.
