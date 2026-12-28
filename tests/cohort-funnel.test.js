'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const test = require('node:test');
const { buildReport } = require('../scripts/cohort-funnel');

const fixtureDir = path.join(__dirname, 'fixtures/cohort-funnel');
const script = path.join(__dirname, '../scripts/cohort-funnel.js');
const run = (dir, ...args) => execFileSync(process.execPath, [script, '--dir', dir, ...args], { encoding: 'utf8' });

test('fixture funnels count ordered, linked stages once per install in its first UTC cohort', () => {
  const report = JSON.parse(run(fixtureDir, '--json'));
  assert.deepEqual(report.cohorts, [
    {
      date: '2026-12-08',
      stages: { install: 4, firstVerifiedBlock: 3, checkoutStart: 2, paid: 1 },
      drops: [
        { from: 'install', to: 'firstVerifiedBlock', count: 1, rate: 1 / 4 },
        { from: 'firstVerifiedBlock', to: 'checkoutStart', count: 1, rate: 1 / 3 },
        { from: 'checkoutStart', to: 'paid', count: 1, rate: 1 / 2 },
      ],
    },
    {
      date: '2026-12-09',
      stages: { install: 1, firstVerifiedBlock: 0, checkoutStart: 0, paid: 0 },
      drops: [
        { from: 'install', to: 'firstVerifiedBlock', count: 1, rate: 1 },
        { from: 'firstVerifiedBlock', to: 'checkoutStart', count: 0, rate: null },
        { from: 'checkoutStart', to: 'paid', count: 0, rate: null },
      ],
    },
  ]);
  assert.deepEqual(report.stages.map(({ cliOptIn }) => cliOptIn), [true, true, false, false]);
  assert.deepEqual(Object.values(report.inputs), [true, true]);
  assert.doesNotMatch(JSON.stringify(report), /install-a|web-a|fixture-a/);
});

test('Markdown prints stage coverage and each drop with its preceding-stage denominator', () => {
  const markdown = run(fixtureDir);
  assert.match(markdown, /CLI telemetry is opt-in/);
  assert.match(markdown, /\*\*First verified block\*\* \(CLI opt-in\)/);
  assert.match(markdown, /\| 2026-12-08 \| 4 \| 3 \| 2 \| 1 \| 1 \(25\.0%\) \| 1 \(33\.3%\) \| 1 \(50\.0%\) \|/);
  assert.match(markdown, /\| 2026-12-09 \| 1 \| 0 \| 0 \| 0 \| 1 \(100\.0%\) \| — \| — \|/);
});

test('identity matching rejects collisions, cross-field lookalikes, and unknown explicit installs', () => {
  const at = '2026-12-08T12:00:00Z';
  const event = (eventType, fields) => ({ eventType, receivedAt: at, ...fields });
  const telemetry = [
    event('cli_init', { installId: 'a', visitorId: 'shared' }),
    event('cli_init', { installId: 'b', visitorId: 'shared' }),
    event('first_block', { installId: 'a', traceId: 'a-trace' }),
    event('checkout_start', { visitorId: 'shared' }),
    event('checkout_start', { sessionId: 'a-trace' }),
    event('checkout_start', { installId: 'different', traceId: 'a-trace' }),
  ];
  assert.equal(buildReport(telemetry, []).cohorts[0].stages.checkoutStart, 0);
  telemetry.push(event('checkout_start', { installId: 'a', visitorId: 'shared', acquisitionId: 'checkout-a' }));
  const revenue = [{ status: 'paid', timestamp: at, acquisitionId: 'checkout-a' }];
  assert.deepEqual(buildReport(telemetry, revenue).cohorts[0].stages, {
    install: 2, firstVerifiedBlock: 1, checkoutStart: 1, paid: 1,
  });
  // A $0 row is a free trial, so it does not reach Paid.
  const trial = [{ ...revenue[0], amountKnown: true, amountCents: 0 }];
  assert.equal(buildReport(telemetry, trial).cohorts[0].stages.paid, 0);
});

test('missing ledgers are disclosed and running the CLI creates no local files', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cohort-funnel-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const report = JSON.parse(run(dir, '--json'));
  assert.deepEqual(report.inputs, { 'telemetry-pings.jsonl': false, 'revenue-events.jsonl': false });
  assert.deepEqual(report.cohorts, []);
  assert.match(run(dir), /Missing local ledger: `revenue-events\.jsonl`/);
  assert.deepEqual(fs.readdirSync(dir), []);
});
