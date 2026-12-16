#!/bin/sh
# Keep the hook payload on stdin for Entire, including during the startup probe.
event=$1
if command -v entire >/dev/null 2>&1; then
  if [ "$event" != session-start ] || entire --version </dev/null >/dev/null 2>&1; then
    exec entire hooks codex "$event"
  fi
fi
if [ "$event" = session-start ]; then
  printf '%s\n' '{"systemMessage":"Entire CLI unavailable. Check PATH and entire --version. See .entire/agent-guide.md for checkout setup."}'
fi
exit 0
