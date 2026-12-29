# Feedback capture and lessons

ThumbGate captures structured thumbs-up and thumbs-down feedback via the CLI and stores inspectable JSONL records in the feedback directory.

## Sub-features

- `fb-capture`: `node bin/cli.js feedback` records a structured thumbs-down event with context.
- `fb-readback`: the stored `feedback-log.jsonl` file contains the new record with matching signal and context.

## How to get to it (user POV)

- Operator runs `thumbgate feedback` (or `node bin/cli.js feedback` in source checkouts) after an agent turn.

## Driving it with CLI

Preconditions: disposable git-initialized `$TG_VERIFY_DIR` (`git -C "$TG_VERIFY_DIR" init -q`) and `$TG_PROOF_DIR` created, `$REPO_ROOT` pointing at the ThumbGate checkout.

- **Capture structured feedback:** run `(cd "$TG_VERIFY_DIR" && node "$REPO_ROOT/bin/cli.js" feedback --feedback down --context "Agent claimed CI green while shard 3 was pending" --tags "ci,honesty") > "$TG_PROOF_DIR/fb-capture.txt" 2>&1` -> exit code `0`.
- **Read back stored record:** run `find "$TG_VERIFY_DIR" -name 'feedback-log.jsonl' -exec cat {} + | tee "$TG_PROOF_DIR/fb-readback.jsonl"` -> contains a JSON line with `"signal":"negative"` (normalized from `--feedback down`) and the recorded context string.

## Gotchas

- Bare thumbs-down with no context is rejected from memory promotion by design; always supply concrete `--context`.
- Isolate via `cd "$TG_VERIFY_DIR"` inside a fresh git directory; never run `export THUMBGATE_*` (blocked by `self-protect-env-override`).
