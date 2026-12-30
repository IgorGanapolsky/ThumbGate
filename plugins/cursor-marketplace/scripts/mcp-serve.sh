#!/usr/bin/env bash
# Start the ThumbGate MCP server from the repository this plugin was installed from.
# The plugin directory is resolved from this script's own path, so the host does not
# need to expand a plugin-root variable, and the caller's working directory is ignored.
# tg_plugin_cli accepts that checkout only when it is the ThumbGate repository that
# contains this plugin at plugins/cursor-marketplace.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=tg-run.sh
. "$HERE/tg-run.sh"

if ! command -v node >/dev/null 2>&1; then
  echo "ThumbGate MCP server needs Node.js." >&2
  exit 127
fi

if plugin_cli="$(tg_plugin_cli)"; then
  exec node "$plugin_cli" "$@"
fi

echo "ThumbGate runtime not found; reinstall the full ThumbGate plugin." >&2
exit 127
