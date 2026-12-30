#!/usr/bin/env bash
# Locate the installed ThumbGate plugin and start its MCP server (mcp-serve.sh).
#
# Both MCP configurations embed this script in bash -c and pass the plugin root as the first argument.
# The desktop app replaces the plugin-root placeholder with the installed plugin directory before launch.
# Self-hosted workers and cloud agents pass the placeholder through as literal text
# (https://forum.cursor.com/t/anysphere-cursor-agent-worker-does-not-expand-claude-plugin-root-or-cursor-plugin-root-for-stdio-plugin-mcp-servers/180425).
# When the handed path is not a real ThumbGate plugin directory, look in the plugin roots the host
# exports, then in the plugin caches under the home directory, and use the newest verified copy.
# Only a directory named plugins/cursor-marketplace inside a ThumbGate repository checkout counts.
# Nothing is downloaded. If no copy is found, an installed thumbgate command is used, as before this launcher.
# The braced plugin-root variables are written without :- so a host that substitutes the placeholder
# as plain text inside the script cannot corrupt them.
set -uo pipefail

thumbgate_plugin_dir() {
  local dir root
  [ -n "${1:-}" ] || return 1
  dir="$(cd "$1" 2>/dev/null && pwd -P)" || return 1
  [ -f "$dir/scripts/mcp-serve.sh" ] || return 1
  case "$dir" in */plugins/cursor-marketplace) ;; *) return 1 ;; esac
  root="$(cd "$dir/../.." 2>/dev/null && pwd -P)" || return 1
  [ -f "$root/bin/cli.js" ] && grep -q "thumbgate" "$root/package.json" 2>/dev/null && grep -q '"name"' "$root/package.json" 2>/dev/null
}

plugin_dir=""
for candidate in "${1:-}" "${CLAUDE_PLUGIN_ROOT-}" "${GROK_PLUGIN_ROOT-}" "${CURSOR_PLUGIN_ROOT-}"; do
  if thumbgate_plugin_dir "$candidate"; then
    plugin_dir="$(cd "$candidate" && pwd -P)"
    break
  fi
done

if [ -z "$plugin_dir" ] && [ -n "${HOME:-}" ]; then
  newest=""
  for cache in "$HOME/.cursor/plugins/cache" "$HOME/.grok/plugins/cache" "$HOME/.grok/plugins"; do
    [ -d "$cache" ] || continue
    for manifest in \
      "$cache"/*/plugins/cursor-marketplace/scripts/mcp-serve.sh \
      "$cache"/*/*/plugins/cursor-marketplace/scripts/mcp-serve.sh \
      "$cache"/*/*/*/plugins/cursor-marketplace/scripts/mcp-serve.sh \
      "$cache"/*/*/*/*/plugins/cursor-marketplace/scripts/mcp-serve.sh; do
      [ -f "$manifest" ] || continue
      thumbgate_plugin_dir "${manifest%/scripts/mcp-serve.sh}" || continue
      if [ -z "$newest" ] || [ "$manifest" -nt "$newest" ]; then newest="$manifest"; fi
    done
  done
  [ -z "$newest" ] || plugin_dir="$(cd "$(dirname "$newest")/.." && pwd -P)"
fi

[ "$#" -eq 0 ] || shift

if [ -n "$plugin_dir" ]; then
  exec bash "$plugin_dir/scripts/mcp-serve.sh" "$@"
fi

if command -v node >/dev/null 2>&1 && command -v thumbgate >/dev/null 2>&1; then
  exec thumbgate "$@"
fi

echo "ThumbGate runtime not found; reinstall the full ThumbGate plugin." >&2
exit 127
