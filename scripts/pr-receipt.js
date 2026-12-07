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

const DAY_MS = 24 * 60 * 60 * 1000;

/** Hosts where ThumbGate warns but cannot deny, read from the product facts so this never drifts from the README table. */
function advisoryHosts(facts) {
  try {
    const f = facts || require('../config/product-facts.json');
    return (f.runtimes || []).filter((r) => /advisory/i.test(r.level || '') && !/^Shell commands/i.test(r.level || '')).map((r) => r.name);
  } catch { return []; }
}

/**
 * What ThumbGate did around this branch, from the local audit log (a recap object from scripts/recap.js).
 * A deny never becomes a commit, so without this a reviewer sees only what got through. The log is per machine:
 * zero records here is reported as "no records on this machine", never as "nothing was blocked".
 */
function gateActivityLines(recap, hosts = advisoryHosts()) {
  const lines = ['', '### ThumbGate activity on this branch'];
  const t = recap && recap.totals;
  const thumbsDown = recap && recap.lessons ? recap.lessons.down : 0;
  const any = t && (t.blocks > 0 || (recap.warnings || 0) > 0 || thumbsDown > 0);
  if (!any) {
    lines.push('- No ThumbGate records on the machine that built this receipt for the branch window. Cloud sessions and other machines keep their own audit log, so this does not show that nothing was blocked.');
  } else {
    lines.push(`- Blocks: **${t.blocks}** (held ${t.held}, overridden ${t.overridden}, re-run and allowed ${t.rerunAllowed}); warnings that did not block: ${recap.warnings || 0}; thumbs-down lessons captured: ${thumbsDown}.`);
    if (recap.oversight && t.blocks) lines.push(`- Row digest \`${recap.oversight.digest.slice(0, 16)}\` (SHA-256 of the block rows in this window). It is a summary check for this receipt, not proof the log is untampered, and it changes if the window moves, so a later rerun will not match it.`);
  }
  if (recap && recap.since && recap.until) lines.push(`- Window: ${recap.since.slice(0, 16).replace('T', ' ')} to ${recap.until.slice(0, 16).replace('T', ' ')} UTC, counted back from the branch's first commit and never less than a day. Work done before that first commit can predate it, and a deny never makes a commit, so earlier blocks may be missing.`);
  if (hosts.length) lines.push(`- Enforcement depends on the host. Advisory only (warns, cannot deny): ${hosts.join('; ')}. A session on one of these has no pre-execution block to count here.`);
  return lines;
}

function buildReceipt({ changed = [], tests = [], baseline, exists, gate } = {}) {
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
  if (gate !== undefined) lines.push(...gateActivityLines(gate));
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

/** Milliseconds since the branch's first commit past base, clamped to 1d..14d; one day when git cannot say. */
function branchWindowMs(base = 'origin/main', now = Date.now()) {
  const r = spawnSync('git', ['log', '--format=%aI', `${base}..HEAD`], { encoding: 'utf8' });
  const first = r.status === 0 ? Date.parse(r.stdout.trim().split('\n').filter(Boolean).pop() || '') : NaN;
  if (!Number.isFinite(first)) return DAY_MS;
  return Math.min(14 * DAY_MS, Math.max(DAY_MS, now - first));
}

function gateActivityForBranch(base = 'origin/main') {
  try { return require('./recap').buildRecapReport({ sinceMs: branchWindowMs(base) }); } catch { return null; }
}

function receiptForBranch(base = 'origin/main') {
  const changed = changedFiles(base);
  const policy = loadPolicy();
  return buildReceipt({ gate: gateActivityForBranch(base), changed, tests: selectTests(changed, { ...policy, maxSelectedTests: Infinity }), baseline: policy.fastTests || [], exists: (p) => fs.existsSync(path.join(__dirname, '..', p)) });
}

if (require.main === module) {
  const i = process.argv.indexOf('--base');
  process.stdout.write(`${receiptForBranch(i > -1 ? process.argv[i + 1] : 'origin/main')}\n`);
}

module.exports = { gateActivityLines, advisoryHosts, branchWindowMs, START, END, wrapReceipt, refreshReceipt, classify, buildReceipt, receiptForBranch };
