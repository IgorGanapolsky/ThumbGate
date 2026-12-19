# ThumbGate Plugin for Entire

This private pilot provides post-change advisory checks on supported command evidence in [Entire](https://entire.com). Local ThumbGate enforcement and Entire review are separate.

## What It Does

- **Ed25519 Plugin Auth & Receipt Verification (`crypto-auth.js`)**: Generates Ed25519 signing keys, verifies Entire install receipts against trusted `https://{jurisdiction}.auth.entire.{io,com}` Cores, and mints short-lived Plugin JWTs (`iss: urn:entire:plugin:{slug}`, `aud: {core}/api/authz/sts`).
- **Verified Webhook Server (`server.js`)**: Verifies EdDSA delivery JWTs, checks `body_sha256` over exact raw request bytes before JSON parsing, rejects replayed `jti` tokens, and tracks installation lifecycle revisions (clearing cached tokens immediately on suspension or deletion).
- **Check Runs & Trail Findings (`evaluator.js`, `entire-client.js`)**: Evaluates commands against ThumbGate's `scripts/security-baseline.js` and `scripts/gates-engine.js`, redacts detected secrets, reports a `thumbgate-policy-gate` Check Suite (`POST /api/v1/repos/{repo_id}/commits/{sha}/check-runs`), and publishes Trail Review Findings (`POST /api/v1/repos/{repo_id}/trails/{number}/reviews/{review_id}/comments`).

## Preview setup (private pilot only)

Entire's [documented Trail webhook](https://docs.entire.com/api-reference/webhooks/trail-change/trail-change-updated)
identifies a commit but does not include command evidence. The standalone
adapter sends no check or findings when command evidence is missing. Keep the
pilot private and out of required gates until the exact deployed revision and
a real scoped installation pass end-to-end verification.

1. **Generate an Ed25519 keypair:**
   ```sh
   node integrations/entire-plugin/server.js genkey > plugin-keys.json
   ```
   Save `privateKeyPem` to a secret store (never commit it) and copy `publicKeyPem` (or `jwk`).

2. **Create the plugin in Entire:**
   Open your Entire project -> **Settings -> Plugins -> Create plugin**:
   - **Slug:** `thumbgate-policy-gate`
   - **Permissions:** `contents:read`, `checks:write`, `findings:write`, `trails:read`
   - **Token keys:** paste your Ed25519 public key
   - **Install URL:** `https://<your-host>/install`
   - **Post-install URL:** `https://<your-host>/callback`
   - **Webhook URL:** `https://<your-host>/webhook`

3. **Run the plugin server:**
   ```sh
   ENTIRE_PLUGIN_SLUG=thumbgate-policy-gate \
   ENTIRE_PLUGIN_PRIVATE_KEY_PATH=/path/to/private.pem \
   PORT=8787 \
   node integrations/entire-plugin/server.js serve
   ```

4. **Local command evaluation (no server needed):**
   ```sh
   node integrations/entire-plugin/server.js check-commands "npm test" "git status"
   ```

Learn more about [local pre-execution checks](https://thumbgate.ai/install). Entire advisory checks do not intercept agent actions.
