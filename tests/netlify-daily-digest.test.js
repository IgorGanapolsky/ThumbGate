'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const load = () => import('../deploy/netlify/functions/daily-digest.mjs');

test('digest shows live metrics and says unavailable for a missing source', async () => {
  const { formatDigest } = await load();
  const out = formatDigest({
    date: 'Wed Dec 23', liveVersion: '1.103.0', npmVersion: '1.93.0',
    merged: [{ number: 1, title: 'fix(x): a <!channel> & b' }], mergedCount: 1,
    waiting: [{ number: 2, title: 'wait', note: 'draft' }], openCount: 1,
    metrics: { downloadsDay: 7, installs: 1971, activeInstalls: 352, checkoutViews: 8, checkoutsStarted: 39, paidOrders: 'at least 0 (Stripe history incomplete)' },
  });
  const text = out.blocks.map((b) => (b.text && b.text.text) || '').join('\n');
  assert.match(text, /7 yesterday, unavailable last 7 days/);
  assert.match(text, /1971 installs \(352 active\)/);
  assert.match(text, /at least 0 \(Stripe history incomplete\) paid orders/);
  assert.match(text, /Stuck or waiting \(1 open\)/);
  assert.doesNotMatch(text, /<!channel>|&amp;|<@/, 'PR titles must not carry Slack control markup');
});

test('digest rejects a non-object body', async () => {
  const { formatDigest } = await load();
  assert.equal(formatDigest(null), null);
});

test('digest says unavailable, not zero, when GitHub did not answer', async () => {
  const { formatDigest } = await load();
  const out = formatDigest({ liveVersion: '1.103.0', merged: [], waiting: [], mergedAvailable: false, openAvailable: false });
  const text = out.blocks.map((b) => (b.text && b.text.text) || '').join('\n');
  assert.match(text, /Finished in the last 24 hours \(unavailable\)/);
  assert.match(text, /Stuck or waiting \(unavailable\)/);
  assert.doesNotMatch(text, /Nothing merged|Nothing waiting/);
});
