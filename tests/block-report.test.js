'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const br = require('../scripts/block-report');

const T0 = Date.parse('2026-12-01T12:00:00Z');
const MIN = 60 * 1000;
const row = (min, decision, gateId, command, extra = {}) => ({
  at: T0 + min * MIN,
  decision,
  gateId,
  toolName: 'Bash',
  toolInput: { command },
  sessionId: 's1',
  ...extra,
});

test('parseSince reads minutes, hours, days and weeks', () => {
  assert.equal(br.parseSince('90m'), 90 * MIN);
  assert.equal(br.parseSince('12h'), 12 * 60 * MIN);
  assert.equal(br.parseSince('7d'), 7 * 24 * 60 * MIN);
  assert.equal(br.parseSince('2w'), 14 * 24 * 60 * MIN);
  assert.equal(br.parseSince('soon'), null);
  assert.equal(br.parseSince('0d'), null);
});

test('each block gets an outcome; overridden and re-run-allowed are false blocks', () => {
  const rows = [
    row(0, 'deny', 'gate-a', 'npm publish'),
    row(5, 'override', null, 'x', { override: { gateId: 'gate-a' } }),
    row(10, 'deny', 'gate-b', 'git push origin main'),
    row(12, 'allow', null, 'git push origin main'),
    row(20, 'deny', 'force-push', 'publish --unsafe'),
    row(30, 'deny', 'gate-c', 'rm build'),
    row(31, 'allow', null, 'rm dist'),
    row(40, 'warn', 'gate-w', 'ls'),
  ];
  const report = br.summarizeBlocks({ rows, hardBlockIds: new Set(['force-push']), sinceMs: 7 * 24 * 60 * MIN, now: T0 + 60 * MIN });
  const outcomes = Object.fromEntries(report.blocks.map((b) => [b.gateId, b.outcome]));
  assert.deepEqual(outcomes, { 'gate-a': 'overridden', 'gate-b': 'rerun-allowed', 'force-push': 'held', 'gate-c': 'held' });
  assert.equal(report.totals.blocks, 4);
  assert.equal(report.totals.falseBlocks, 2);
  assert.equal(report.totals.falseBlockPct, 50);
  assert.deepEqual(report.routine, { blocks: 3, falseBlocks: 2, falseBlockPct: 66.7 });
  assert.equal(report.warnings, 1);
  assert.equal(report.byGate.find((g) => g.gateId === 'force-push').routine, false);
});

test('a later call in another session or after an hour is not a re-run', () => {
  const rows = [
    row(0, 'deny', 'gate-a', 'make deploy'),
    row(5, 'allow', null, 'make deploy', { sessionId: 's2' }),
    row(70, 'allow', null, 'make deploy'),
  ];
  const report = br.summarizeBlocks({ rows, sinceMs: 7 * 24 * 60 * MIN, now: T0 + 80 * MIN });
  assert.equal(report.blocks[0].outcome, 'held');
  assert.equal(report.totals.falseBlocks, 0);
});

test('repeated denies on the same call are one incident with the final outcome', () => {
  const rows = [
    row(0, 'deny', 'gate-a', 'npm run release'),
    row(1, 'deny', 'gate-a', 'npm run release'),
    row(2, 'deny', 'gate-a', 'npm run release'),
    row(3, 'allow', null, 'npm run release'),
  ];
  const report = br.summarizeBlocks({ rows, sinceMs: 7 * 24 * 60 * MIN, now: T0 + 10 * MIN });
  assert.equal(report.totals.blocks, 1);
  assert.equal(report.blocks[0].repeats, 2);
  assert.equal(report.blocks[0].outcome, 'rerun-allowed');
});

test('deny, successful retry, deny again are two incidents', () => {
  const rows = [
    row(0, 'deny', 'gate-a', 'make ship'),
    row(1, 'allow', null, 'make ship'),
    row(2, 'deny', 'gate-a', 'make ship'),
  ];
  const report = br.summarizeBlocks({ rows, sinceMs: 7 * 24 * 60 * MIN, now: T0 + 10 * MIN });
  assert.deepEqual(report.blocks.map((b) => b.outcome), ['rerun-allowed', 'held']);
  assert.equal(report.totals.falseBlocks, 1);
});

test('an allowed retry in another project does not mark the block false', () => {
  const rows = [
    row(0, 'deny', 'gate-a', 'npm publish', { projectKey: 'proj-a' }),
    row(1, 'allow', null, 'npm publish', { projectKey: 'proj-b' }),
  ];
  const report = br.summarizeBlocks({ rows, sinceMs: 7 * 24 * 60 * MIN, now: T0 + 10 * MIN });
  assert.equal(report.blocks[0].outcome, 'held');
});

test('buildBlockReport reads the audit trail of the given stores and respects the window', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-blocks-'));
  const now = Date.now();
  const lines = [
    { timestamp: new Date(now - 10 * 24 * 60 * MIN).toISOString(), decision: 'deny', gateId: 'old-gate', toolInput: { command: 'a' } },
    { timestamp: new Date(now - 60 * MIN).toISOString(), decision: 'deny', gateId: 'new-gate', toolInput: { command: 'b' }, sessionId: 'x' },
  ];
  fs.writeFileSync(path.join(dir, 'audit-trail.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const report = br.buildBlockReport({ stores: [dir], sinceMs: 7 * 24 * 60 * MIN, now });
  assert.deepEqual(report.blocks.map((b) => b.gateId), ['new-gate']);
  const text = br.formatBlockReport(report);
  assert.match(text, /blocks: 1 {2}held: 1/);
  assert.match(text, /new-gate {2}held {2}b/);
});

test('thumbgate blocks prints a report and rejects a bad --since', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-blocks-cli-'));
  const cli = path.join(__dirname, '..', 'bin', 'cli.js');
  const env = { ...process.env, THUMBGATE_FEEDBACK_DIR: dir, THUMBGATE_SELF_IMPROVE: '0' };
  const out = execFileSync(process.execPath, [cli, 'blocks', '--since=2d', '--json'], { env, encoding: 'utf8' });
  const report = JSON.parse(out);
  assert.equal(report.totals.blocks, 0);
  assert.deepEqual(report.stores, [dir]);
  let failed = false;
  try {
    execFileSync(process.execPath, [cli, 'blocks', '--since=later'], { env, encoding: 'utf8', stdio: 'pipe' });
  } catch (err) {
    failed = true;
    assert.match(String(err.stderr), /Usage: npx thumbgate blocks/);
  }
  assert.ok(failed, 'bad --since exits non-zero');
});

test('scorecard counts attempts per blocked action and retry loops', () => {
  const rows = [
    row(0, 'deny', 'gate-a', 'rm build'),
    row(1, 'deny', 'gate-a', 'rm build'),
    row(2, 'deny', 'gate-a', 'rm build'),
    row(30, 'deny', 'gate-b', 'npm publish'),
  ];
  const report = br.summarizeBlocks({ rows, sinceMs: 7 * 24 * 60 * MIN, now: T0 + 60 * MIN });
  assert.equal(report.totals.blocks, 2);
  assert.equal(report.totals.attemptsPerBlock, 2);
  assert.equal(report.totals.retryLoops, 1);
  assert.equal(report.totals.heldPct, 100);
  assert.match(br.formatBlockReport(report), /scorecard: 100% of blocks stood, 0% were false, 2 attempts per blocked action, 1 retried 3\+ times/);
});
