# Hosted API health and pricing

ThumbGate serves `/health` JSON metadata and the `/pricing` HTML page from `src/api/server.js`.

## Sub-features

- `api-health`: `GET /health` returns HTTP 200 JSON with `status` and package `version`.
- `api-pricing`: `GET /pricing` returns HTTP 200 HTML containing the active `$19` Pro and `$24` Team pricing tiers.

## How to get to it (user POV)

- Browser or health probe requests `https://thumbgate.ai/health` and `https://thumbgate.ai/pricing` (or local `http://127.0.0.1:<port>` during verification).

## Driving it with local HTTP server

Preconditions: server launched on `PORT=0` per `../SKILL.md`, `$PORT` extracted from `$TG_VERIFY_DIR/server.log`.

- **Check health endpoint:** run `curl -sf "http://127.0.0.1:${PORT}/health" | tee "$TG_PROOF_DIR/api-health.json"` -> HTTP 200 JSON with version matching `package.json`.
- **Check pricing page:** run `curl -sf "http://127.0.0.1:${PORT}/pricing" > "$TG_PROOF_DIR/api-pricing.html" && grep -E '\$19|\$24' "$TG_PROOF_DIR/api-pricing.html" | head -n 4` -> HTTP 200 HTML containing both `$19` and `$24`.

## Gotchas

- Always kill `$TG_SERVER_PID` in cleanup; never kill all `node` processes.
- Never submit live checkout or payment forms during verification.
