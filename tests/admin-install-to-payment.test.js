'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const html = fs.readFileSync(require.resolve('../public/admin.html'), 'utf8');

function rowsFn() {
  const fn = html.match(/function installToPaymentRows\(real\) \{[\s\S]*?\n      \}/)[0];
  return vm.runInNewContext('(' + fn + ')');
}

const sample = {
  last7Days: {
    activationFunnel: { cliInstalls: 26, activatedInstalls: 10, upsellShownInstalls: 0 },
    paidPath: { firstBlockCheckoutViews: 0, firstBlockCheckoutViewsByChannel: { claudeCodePlugin: 0, other: 0 }, proCheckoutsStarted: 15 },
  },
  last30Days: {
    activationFunnel: { cliInstalls: 316, activatedInstalls: 148, upsellShownInstalls: 2 },
    paidPath: { firstBlockCheckoutViews: 6, firstBlockCheckoutViewsByChannel: { claudeCodePlugin: 0, other: 6 }, proCheckoutsStarted: 70 },
  },
  paidOrders: { last7Days: 0, last30Days: 0, complete: true },
};

test('install-to-payment rows read each step for 7 and 30 days, in funnel order', () => {
  const rows = JSON.parse(JSON.stringify(rowsFn()(sample)));
  assert.deepEqual(rows.map((r) => r.step), [
    'New CLI installs',
    'First real block (activated)',
    'Saw the Pro offer after a block',
    'Opened checkout from that offer',
    'Of those, from the Claude Code plugin',
    'Started a Pro checkout, any source',
    'Paid',
  ]);
  assert.deepEqual(rows.map((r) => r['7 days']), [26, 10, 0, 0, 0, 15, 0]);
  assert.deepEqual(rows.map((r) => r['30 days']), [316, 148, 2, 6, 0, 70, 0]);
  assert.equal(rows.at(-1).unit, 'Stripe-reconciled orders');
});

test('a missing or incomplete number stays unknown, never a zero', () => {
  const rows = JSON.parse(JSON.stringify(rowsFn()({ last7Days: {}, paidOrders: { last7Days: 0, complete: false } })));
  for (const row of rows) {
    assert.equal(row['7 days'], null, row.step);
    assert.equal(row['30 days'], null, row.step);
  }
});

test('the overview shows the funnel and says when telemetry is unavailable', () => {
  assert.match(html, /read\('\/v1\/metrics\/real'\)/);
  assert.match(html, /Install to payment · CLI telemetry/);
  assert.match(html, /Install telemetry is unavailable right now\. No zero is inferred\./);
});
