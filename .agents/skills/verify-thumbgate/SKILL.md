---
name: verify-thumbgate
description: Drive the real ThumbGate CLI, PreToolUse hook, local API server, and live repo claim receipt to prove changes work against the real artifact. Use before claiming any ThumbGate fix, gate change, API update, or repo state is verified.
---

# Verify ThumbGate

Verify ThumbGate against the real CLI, hook stdin/stdout protocol, isolated local HTTP server, and live GitHub claim receipt. Read [features/README.md](./features/README.md) before driving a feature.

## Launch

Every run uses a disposable working directory and random localhost port (`PORT=0`) so concurrent runs never touch the main repo checkout or alter `THUMBGATE_*` environment variables (which ThumbGate's `self-protect-env-override` gate intentionally blocks).

```bash
RUN_ID="tg-verify-$(date +%s)-$$"
TG_VERIFY_DIR="/tmp/${RUN_ID}"
TG_PROOF_DIR="/tmp/${RUN_ID}-proof"
mkdir -p "$TG_VERIFY_DIR" "$TG_PROOF_DIR"
```

- CLI and PreToolUse hook need no daemon; run both `node "$REPO_ROOT/bin/cli.js"` and `node "$REPO_ROOT/scripts/hook-pre-tool-use.js"` from inside `$TG_VERIFY_DIR` (and also pass `"cwd":"$TG_VERIFY_DIR"` in hook stdin JSON).
- Local API server (when testing HTTP routes):
  Initialize a disposable git workspace in `$TG_VERIFY_DIR` first so `getFeedbackPaths()` and `break-it` maintenance stay isolated from the real repo checkout, then run the absolute server path from inside `$TG_VERIFY_DIR`:
  ```bash
  REPO_ROOT="$(pwd)"
  git -C "$TG_VERIFY_DIR" init -q
  (cd "$TG_VERIFY_DIR" && HOST=127.0.0.1 PORT=0 THUMBGATE_ALLOW_INSECURE=true exec node "$REPO_ROOT/src/api/server.js" >"$TG_VERIFY_DIR/server.log" 2>&1) &
  TG_SERVER_PID=$!
  ```
  Wait until `server.log` prints the bound `http://127.0.0.1:<port>` URL and `curl -sf http://127.0.0.1:<port>/health` returns HTTP 200 JSON with `version` matching `package.json` (`status` is `ok`, or `degraded` locally when `buildSha` is unset).

## Doctor

Run this read-only check before driving features:

```bash
node bin/cli.js --version && node scripts/codeql-preflight.js --base origin/main --head HEAD && git rev-parse --short HEAD
```

Require exit code `0`, valid version string, and zero CodeQL preflight errors.

## Drive

Follow the feature map recipes in [features/README.md](./features/README.md):

- PreToolUse secret and destructive-command gates: [features/pretooluse-secret-and-rm-gates.md](./features/pretooluse-secret-and-rm-gates.md)
- Feedback capture and lesson lookup: [features/feedback-capture-and-lessons.md](./features/feedback-capture-and-lessons.md)
- Local API health and pricing HTML: [features/hosted-api-health-and-pricing.md](./features/hosted-api-health-and-pricing.md)
- Live GitHub repo truth receipt: [features/repo-claim-receipt.md](./features/repo-claim-receipt.md)

## Evidence

Save every command, stdout, stderr, exit code, and observed file/JSON diff into `$TG_PROOF_DIR/<feature-id>.txt`.

- Exercise the real user path (CLI command, hook stdin JSON, HTTP request, or live `gh` API), never an internal setter.
- Record both the action and the resulting side effect (exit code, JSON decision, persisted JSONL entry, or HTTP response body).
- Never claim `main` green, `CodeQL=0`, or PR merged without running [features/repo-claim-receipt.md](./features/repo-claim-receipt.md) in the same turn and pasting the verbatim TRUE/FALSE table.

## Cleanup

Tear down only processes started by this run and delete `$TG_VERIFY_DIR`. Never delete `$TG_PROOF_DIR`.

```bash
if [ -n "${TG_SERVER_PID:-}" ]; then kill "$TG_SERVER_PID" 2>/dev/null || true; wait "$TG_SERVER_PID" 2>/dev/null || true; fi
rm -rf "$TG_VERIFY_DIR"
ls -la "$TG_PROOF_DIR"
```

Confirm `$TG_PROOF_DIR` still contains the proof files after cleanup.
