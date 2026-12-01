#!/usr/bin/env python3
"""Fail-open PAX before_tool adapter for ThumbGate's local gate-check."""

# Fail open: malformed input, startup/timeout failures, and unexpected or
# unparseable ThumbGate output exit 0 so PAX continues rather than blocking.

import json
import subprocess
import sys


def main() -> int:
    try:
        raw_input = sys.stdin.read()
        proposed_call = json.loads(raw_input)
        if not isinstance(proposed_call, dict):
            return 0

        result = subprocess.run(
            ["npx", "thumbgate", "gate-check"],
            input=raw_input,
            text=True,
            capture_output=True,
            timeout=20,
            check=False,
        )
        response = json.loads(result.stdout)
        if not isinstance(response, dict):
            return 0
        # gate-check emits Claude Code's PreToolUse shape: the deny lives in
        # hookSpecificOutput.permissionDecision, with decision "block" beside it.
        # The top-level permissionDecision is kept for older or flat responses.
        hook_output = response.get("hookSpecificOutput")
        nested_decision = (
            hook_output.get("permissionDecision") if isinstance(hook_output, dict) else None
        )
        if (
            nested_decision == "deny"
            or response.get("permissionDecision") == "deny"
            or response.get("decision") == "block"
        ):
            return 2
        # Allow, warn (additionalContext), and any unrecognized valid response
        # continue. gate-check's process exit code is intentionally ignored.
        return 0
    except Exception:
        # Includes malformed stdin, inability to start npx, timeout, and bad
        # output. Fail open to match PAX's documented hook-failure behavior.
        return 0


if __name__ == "__main__":
    sys.exit(main())
