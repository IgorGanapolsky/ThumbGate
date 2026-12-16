#!/usr/bin/env node
'use strict';
// CI trial helper: run every stage of `npm test` without stopping at the first
// failure, so each CI provider reports a comparable full-suite wall-clock time.
// Not used by the real CI. Prints one summary line per failed stage.
const { spawnSync } = require('child_process');
const stages = require('../package.json').scripts.test.split(' && ').map((s) => s.trim()).filter(Boolean);
const start = Date.now();
const failed = [];
stages.forEach((cmd, i) => {
  const t = Date.now();
  const r = spawnSync(cmd, { shell: true, stdio: ['ignore', 'ignore', 'ignore'], env: process.env });
  const ok = r.status === 0;
  if (!ok) failed.push(`${cmd} (exit ${r.status}, ${((Date.now() - t) / 1000).toFixed(1)}s)`);
  if ((i + 1) % 50 === 0) console.log(`progress ${i + 1}/${stages.length} at ${((Date.now() - start) / 1000).toFixed(0)}s`);
});
console.log(`=== all stages done: ${stages.length} run, ${failed.length} failed, total ${((Date.now() - start) / 1000).toFixed(0)}s ===`);
failed.forEach((f) => console.log(`FAILED STAGE: ${f}`));
process.exit(0);
