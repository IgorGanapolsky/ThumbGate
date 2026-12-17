#!/usr/bin/env sh
set -eu

# Wire deterministic ThumbGate hooks inside the Docker Sandbox before launching the agent.
# Docker Sandboxes isolate the host machine; ThumbGate governs the actor's decisions inside it.
AGENT="${THUMBGATE_SANDBOX_AGENT:-claude}"

if command -v thumbgate >/dev/null 2>&1; then
  thumbgate init --agent "$AGENT" --non-interactive >/dev/null 2>&1 || true
fi

exec "$@"
