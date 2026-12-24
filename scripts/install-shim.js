'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const SHIM_DIR = path.join(os.homedir(), '.thumbgate', 'bin');
const SHIM_PATH = path.join(SHIM_DIR, 'thumbgate-hook');

// Keep machine-local hook paths out of shared project files. A managed install
// follows the verified launcher when the owner explicitly changes versions.
function shimContent() {
  const root = path.resolve(__dirname,'..');
  const prefix = path.resolve(root,'../../..');
  const managed = path.join(prefix,'lib','thumbgate')===path.dirname(root) && require('../package.json').thumbgatePortable===1;
  const cli = managed ? path.join(prefix,'bin','thumbgate') : path.join(root,'bin','cli.js');
  const quote = s => "'" + s.replace(/'/g,"'\\''") + "'";
  return `#!/bin/sh
set -eu
CLI=${quote(cli)}
NODE=${quote(process.execPath)}
if [ -f "$CLI" ] && [ -x "$NODE" ]; then
  exec "$NODE" "$CLI" "$@"
fi
printf '%s\\n' "thumbgate: local runtime missing. Repair the install and run thumbgate init." >&2
# Fail closed by default (issue #6338): exit 1 is a non-blocking error to Claude Code, so the tool call would run
# unchecked. Exit 2 blocks it. Read-only tools (Read, Grep, Glob, LS, WebSearch, TodoWrite) still pass so the agent can
# look around and tell the person to repair; every shell, write, edit, fetch and MCP call is blocked until the runtime
# is back. THUMBGATE_FAIL_MODE=open restores the old fail-open behaviour.
if [ "\${THUMBGATE_FAIL_MODE:-closed}" != "open" ] && [ "\${1:-}" = "gate-check" ]; then
  PAYLOAD="$(head -c 65536 2>/dev/null || true)"
  if printf '%s' "$PAYLOAD" | grep -Eq '"tool_name"[[:space:]]*:[[:space:]]*"(Read|Grep|Glob|LS|NotebookRead|WebSearch|TodoWrite|TodoRead)"'; then
    exit 0
  fi
  printf '%s\n' "thumbgate: gate runtime missing, blocking this tool call (fail-closed; THUMBGATE_FAIL_MODE=open to allow). Repair: https://thumbgate.ai/install" >&2
  exit 2
fi
exit 1
`;
}

function installShim() {
  fs.mkdirSync(SHIM_DIR, { recursive: true });
  fs.writeFileSync(SHIM_PATH, shimContent(), { mode: 0o755 });
  return SHIM_PATH;
}

function shimInstalled() {
  try {
    return fs.existsSync(SHIM_PATH) && (fs.statSync(SHIM_PATH).mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

function shimPath() {
  return SHIM_PATH;
}

module.exports = {
  installShim,
  shimInstalled,
  shimPath,
  shimContent,
  SHIM_DIR,
  SHIM_PATH,
};
