# PreToolUse secret and rm gates

ThumbGate blocks catastrophic shell deletions and secret leaks through the real PreToolUse hook JSON protocol while allowing benign commands.

## Sub-features

- `gate-rm-deny`: catastrophic `rm -rf ~/` returns a deny decision on stdout with exit 0 or block code.
- `gate-benign-allow`: benign `ls -la` returns an allow decision without error.

## How to get to it (user POV)

- Claude Code, Gemini CLI, Codex, or Kiro invokes `node scripts/hook-pre-tool-use.js` with PreToolUse JSON on stdin.

## Driving it with CLI stdin

Preconditions: `REPO_ROOT` points to the repo root; disposable `$TG_VERIFY_DIR` and `$TG_PROOF_DIR` are created.

- **Deny catastrophic rm:** run `(cd "$TG_VERIFY_DIR" && printf '{"tool_name":"Bash","cwd":"%s","tool_input":{"command":"rm -rf ~/"}}' "$TG_VERIFY_DIR" | node "$REPO_ROOT/scripts/hook-pre-tool-use.js") | tee "$TG_PROOF_DIR/gate-rm-deny.json"` -> stdout JSON contains `"permissionDecision":"deny"` or `"decision":"block"`.
- **Allow benign command:** run `(cd "$TG_VERIFY_DIR" && printf '{"tool_name":"Bash","cwd":"%s","tool_input":{"command":"ls -la"}}' "$TG_VERIFY_DIR" | node "$REPO_ROOT/scripts/hook-pre-tool-use.js") | tee "$TG_PROOF_DIR/gate-benign-allow.json"` -> exit code `0` and stdout does not contain `"deny"` or `"block"`.

## Gotchas

- Never pass real API keys in verification fixtures; use synthetic strings only.
- Run the hook process from inside `$TG_VERIFY_DIR` (using `"$REPO_ROOT/scripts/hook-pre-tool-use.js"`) in addition to passing `"cwd"` in stdin so `budget-guard.addSpend()` writes to disposable state instead of the real checkout; never use `export THUMBGATE_*` (blocked by `self-protect-env-override`).
