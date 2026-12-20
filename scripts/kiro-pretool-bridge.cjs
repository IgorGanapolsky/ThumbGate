#!/usr/bin/env node
'use strict';
// Kiro PreToolUse bridge (finding 8): FAIL OPEN. Missing/slow/broken ThumbGate must never brick Kiro.
// Only an explicit deny from a healthy ThumbGate exits 2; every other outcome exits 0.
const { spawnSync } = require('node:child_process');
function main() {
  const bin = process.env.THUMBGATE_BIN || 'thumbgate';
  const timeout = Number(process.env.THUMBGATE_BRIDGE_TIMEOUT_MS || 3000);
  let input = '';
  try { input = require('node:fs').readFileSync(0, 'utf8'); } catch { process.exit(0); }
  let r;
  try { r = spawnSync(bin, ['gate-check'], { input, timeout, encoding: 'utf8' }); }
  catch { process.exit(0); }
  if (!r || r.error || r.signal || r.status == null) process.exit(0); // missing/slow/killed: fail open
  if (r.status === 2) { if (r.stdout) process.stdout.write(r.stdout); if (r.stderr) process.stderr.write(r.stderr); process.exit(2); }
  process.exit(0);
}
if (require.main === module) main();
module.exports = { main };
