#!/usr/bin/env node
'use strict';

// After a deploy: did the saved connector sign-ins survive? Compares the /health JSON read before the deploy with the one
// read after it (docs/designs/2026-12-30-deploy-signin-guard.md). Exit 1 means fail the run.
const fs = require('node:fs');

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function evaluate(before, after) {
  const hadSignIns = Boolean(before && before.checks && before.checks.oauthStore && before.checks.oauthStore.hasSignIns === true);
  const store = after && after.checks && after.checks.oauthStore;
  if (hadSignIns && !after) return { exit: 1, line: 'Saved sign-ins existed before the deploy and the after-deploy health could not be read.' };
  if (hadSignIns && !(store && store.hasSignIns === true)) return { exit: 1, line: 'Saved sign-ins existed before the deploy and are gone now.' };
  if (after && !(store && store.persistent === true && !store.lastSaveError)) return { exit: 1, line: 'The sign-in store is not durable or failed its last save.' };
  const baseline = Boolean(before && before.checks && before.checks.oauthStore && 'hasSignIns' in before.checks.oauthStore);
  if (!baseline || !after) return { exit: 0, line: '::warning::No baseline to compare (older build or unreachable site); durability was checked only if the after file was readable.' };
  return { exit: 0, line: 'No saved sign-ins were lost in the deploy.' };
}

// Same build with an uptime that did not drop: the after snapshot may still come from the instance that was running before
// (a detached deploy of the same SHA), so comparing the two would prove nothing.
function sameInstance(before, after) {
  if (!before || !after || !before.buildSha || before.buildSha !== after.buildSha) return false;
  return typeof before.uptime === 'number' && typeof after.uptime === 'number' && after.uptime >= before.uptime;
}

if (require.main === module) {
  const [beforeFile, afterFile] = process.argv.slice(2);
  const before = readJson(beforeFile);
  const after = readJson(afterFile);
  if (sameInstance(before, after)) {
    console.log('::warning::The after-deploy health still came from the instance that was running before; the sign-in check was skipped.');
    process.exit(0);
  }
  const result = evaluate(before, after);
  console.log(result.line);
  process.exit(result.exit);
}

module.exports = { evaluate, sameInstance };
