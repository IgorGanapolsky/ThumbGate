'use strict';

// Print one validated Agent-Owner alias or "Owner unverified". Never echo the PR body.
const { body } = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
const lines = typeof body === 'string' ? body.split(/\r?\n/).filter(line => /^Agent-Owner:/i.test(line)) : [];
const owner = lines.length === 1 ? lines[0].slice('Agent-Owner:'.length).trim().toLowerCase() : '';
const valid = owner.length <= 32 && /^[a-z]{1,16}(?:-[a-z]{1,16})*(?:-?\d{1,2})?$/.test(owner)
  && owner !== 'unclaimed' && !/^(?:sk-|xox[baprs]-)/.test(owner);
console.log(valid ? owner : 'Owner unverified');
