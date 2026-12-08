'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildReport, toMarkdown } = require('../scripts/checkout-follow-up');

const NOW = Date.parse('2026-12-08T18:00:00Z');
const hoursAgo = (h) => new Date(NOW - h * 3600 * 1000).toISOString();

test('a click with a matching paid order is not a follow-up', () => {
  const report = buildReport(
    [{ eventType: 'checkout_start', receivedAt: hoursAgo(48), installId: 'i1' }],
    [{ status: 'paid', timestamp: hoursAgo(47), installId: 'i1', customerId: 'c1' }],
    { now: NOW },
  );
  assert.equal(report.paid, 1);
  assert.equal(report.needFollowUp, 0);
});

test('a click older than 24h with no paid order needs follow-up', () => {
  const report = buildReport(
    [{ eventType: 'checkout_start', receivedAt: hoursAgo(30), installId: 'i2', source: 'cli' }],
    [],
    { now: NOW },
  );
  assert.equal(report.needFollowUp, 1);
  assert.equal(report.items[0].hoursSinceClick, 30);
  assert.equal(report.items[0].source, 'cli');
  assert.match(toMarkdown(report), /\| cli \|/);
});

test('a click under 24h old is not judged yet', () => {
  const report = buildReport(
    [{ eventType: 'checkout_start', receivedAt: hoursAgo(3), installId: 'i3' }],
    [],
    { now: NOW },
  );
  assert.equal(report.tooRecentToJudge, 1);
  assert.equal(report.needFollowUp, 0);
});

test('a paid order before the click does not count, and non-checkout events are ignored', () => {
  const report = buildReport(
    [
      { eventType: 'checkout_start', receivedAt: hoursAgo(30), installId: 'i4' },
      { eventType: 'page_view', receivedAt: hoursAgo(30), installId: 'i5' },
    ],
    [{ status: 'paid', timestamp: hoursAgo(60), installId: 'i4', customerId: 'c4' }],
    { now: NOW },
  );
  assert.equal(report.checkoutClicks, 1);
  assert.equal(report.needFollowUp, 1);
});
