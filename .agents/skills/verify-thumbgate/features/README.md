# ThumbGate verification map

Maintained index for verifying user-facing ThumbGate behavior against the real CLI, PreToolUse hook, local API server, and live GitHub claim receipt.

## Baseline preconditions

- Isolate verification state in a disposable `/tmp/tg-verify-*` working directory (via `cd` or `"cwd"` in hook stdin JSON); never run `export THUMBGATE_*` because `self-protect-env-override` blocks it.
- Save proof transcripts to a separate `/tmp/tg-verify-*-proof` directory that survives cleanup.
- Run Doctor from `../SKILL.md` before driving any feature.

## Proof and skip reporting

- Capture command, stdout, stderr, exit code, and observed file or JSON state.
- Report any unreachable path with the attempted command and unmet precondition.
- Never claim a skipped entry point passed through a proxy check.

## Features

- [PreToolUse secret and rm gates](./pretooluse-secret-and-rm-gates.md) covers real stdin hook JSON blocking catastrophic `rm -rf ~/` and allowing safe commands.
- [Feedback capture and lessons](./feedback-capture-and-lessons.md) covers recording thumbs-down feedback and reading back stored memory.
- [Hosted API health and pricing](./hosted-api-health-and-pricing.md) covers starting the local HTTP server and checking `/health` and `/pricing`.
- [Repo claim receipt](./repo-claim-receipt.md) covers live GitHub PR, issue, CodeQL, and `main` CI verification before any status claim.
