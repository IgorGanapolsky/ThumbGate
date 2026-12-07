'use strict';

/**
 * Verification receipt for a pull request body.
 *
 * Idea from The New Stack on Claude Ship (2026-12-05): review is the cheapest signal, not proof the change works,
 * and auto-approval should widen only as verification gets deeper. This turns that into a short block a reviewer
 * can read in ten seconds: the evidence depth, the tests the ship gate will run, whether a contract surface moved,
 * and what nothing has checked yet. It reads the diff and the test names only; it runs nothing and claims nothing
 * beyond them. `npm run ship` puts it in the PR body when no --body-file is given.
 *
 *   node scripts/pr-receipt.js [--base origin/main]
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { selectTests, loadPolicy, evidenceFor, fileList } = require('./ship-policy');

const START = '<!-- pr-receipt:start -->';
const END = '<!-- pr-receipt:end -->';

function classify(changed = [], tests = [], policy = loadPolicy(), options = {}) {
  return evidenceFor(changed, tests, policy, options);
}

function buildReceipt({ changed = [], tests = [], baseline, exists } = {}) {
  const base = loadPolicy();
  // Forced to observe: the receipt only reports, so it never shows the gate's fail-closed value.
  const policy = { ...base, fastTests: baseline || base.fastTests, evidence: { ...(base.evidence || {}), mode: 'observe' } };
  const ev = evidenceFor(changed, tests, policy, { exists: exists || (() => true) });
  if (!ev) return '## Verification receipt\n\n- Evidence depth could not be computed here. See the ship gate comment.';
  const { depth, contract, chosen, unit, integration, baseline: base0 } = ev;
  const lines = ['## Verification receipt', ''];
  lines.push(`- **Evidence depth: ${depth}** (by test file name, on this branch). ${chosen.length} test file${chosen.length === 1 ? '' : 's'} chosen for this diff (${unit.length} unit, ${integration.length} integration or end-to-end), plus ${base0.length} always-run baseline, across ${changed.length} changed file${changed.length === 1 ? '' : 's'}.`);
  if (contract.length) {
    lines.push(`- **Contract surface touched:** ${fileList(contract)}.`);
    lines.push(depth === 'integration'
      ? '  - An integration-level test is selected. Reviewer: confirm it reads an older payload or a real consumer, not only a fresh one.'
      : '  - Only unit-level evidence is selected. Reviewer: unit tests do not show an older reader or a downstream consumer still works. Say what was run against one, or treat this as unverified.');
  } else {
    lines.push('- Contract surface touched: none.');
  }
  lines.push('- **Not verified by this receipt:** behavior in production, older installed versions, and anything the selected tests do not load. Add the command output below if you ran them.');
  if (tests.length) {
    lines.push('', '<details><summary>Tests selected</summary>', '', ...tests.slice(0, 20).map((t) => `- \`${t}\``), tests.length > 20 ? `- and ${tests.length - 20} more` : '', '', '</details>');
  }
  return lines.filter((l, i, arr) => !(l === '' && arr[i - 1] === '')).join('\n');
}

/** The receipt wrapped in markers so a later `npm run ship` can refresh just this block. */
function wrapReceipt(receipt) { return `${START}\n${receipt}\n${END}`; }

/** Swap the marked block in an existing PR body for a fresh receipt; null when the body has no marked block (author-written body stays untouched). */
function refreshReceipt(body = '', receipt = '') {
  const a = body.indexOf(START);
  const b = body.indexOf(END);
  if (a < 0 || b < a) return null;
  return `${body.slice(0, a)}${wrapReceipt(receipt)}${body.slice(b + END.length)}`;
}

function changedFiles(base = 'origin/main') {
  const r = spawnSync('git', ['diff', '--name-only', `${base}...HEAD`], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.split('\n').filter(Boolean) : [];
}

function receiptForBranch(base = 'origin/main') {
  const changed = changedFiles(base);
  const policy = loadPolicy();
  return buildReceipt({ changed, tests: selectTests(changed, { ...policy, maxSelectedTests: Infinity }), baseline: policy.fastTests || [], exists: (p) => fs.existsSync(path.join(__dirname, '..', p)) });
}

if (require.main === module) {
  const i = process.argv.indexOf('--base');
  process.stdout.write(`${receiptForBranch(i > -1 ? process.argv[i + 1] : 'origin/main')}\n`);
}

module.exports = { START, END, wrapReceipt, refreshReceipt, classify, buildReceipt, receiptForBranch };
