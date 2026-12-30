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

// Same build whose uptime grew by about the time between the two snapshots: the same process answered both, so the after snapshot
// may still come from the instance that was running before (a detached deploy of the same SHA) and comparing them proves nothing.
// A replacement process reports less uptime than the time between the files. Only a replacement that booted within the slack of the
// old process's own boot (an old process only seconds old at the baseline) cannot be told apart this way; /health has no process id.
const SAME_INSTANCE_SLACK_SECONDS = 5;
function sameInstance(before, after, elapsedSeconds) {
  if (!before || !after || !before.buildSha || before.buildSha !== after.buildSha) return false;
  if (typeof before.uptime !== 'number' || typeof after.uptime !== 'number' || typeof elapsedSeconds !== 'number') return false;
  return Math.abs((after.uptime - before.uptime) - elapsedSeconds) <= SAME_INSTANCE_SLACK_SECONDS;
}

function elapsedBetween(beforeFile, afterFile) {
  try { return (fs.statSync(afterFile).mtimeMs - fs.statSync(beforeFile).mtimeMs) / 1000; } catch { return null; }
}

if (require.main === module) {
  const [beforeFile, afterFile] = process.argv.slice(2);
  const before = readJson(beforeFile);
  const after = readJson(afterFile);
  if (sameInstance(before, after, elapsedBetween(beforeFile, afterFile))) {
    // Only the sign-in comparison is skipped; a store that is not durable or failed to save is still a failure.
    const store = after.checks && after.checks.oauthStore;
    if (!(store && store.persistent === true && !store.lastSaveError)) {
      console.log('The sign-in store is not durable or failed its last save.');
      process.exit(1);
    }
    console.log('::warning::The after-deploy health still came from the instance that was running before; the sign-in comparison was skipped.');
    process.exit(0);
  }
  const result = evaluate(before, after);
  console.log(result.line);
  process.exit(result.exit);
}

module.exports = { evaluate, sameInstance };
