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

test('a repeat buyer: an old order plus a later order still matches the later click', () => {
  const report = buildReport(
    [{ eventType: 'checkout_start', receivedAt: hoursAgo(30), installId: 'i6' }],
    [
      { status: 'paid', timestamp: hoursAgo(500), installId: 'i6' },
      { status: 'paid', timestamp: hoursAgo(29), installId: 'i6' },
    ],
    { now: NOW },
  );
  assert.equal(report.paid, 1);
  assert.equal(report.needFollowUp, 0);
});

test('an undated paid order counts as paid, and a refunded one does not', () => {
  const click = [{ eventType: 'checkout_start', receivedAt: hoursAgo(30), installId: 'i7' }];
  assert.equal(buildReport(click, [{ status: 'paid', installId: 'i7' }], { now: NOW }).paid, 1);
  assert.equal(buildReport(click, [{ status: 'refunded', timestamp: hoursAgo(29), installId: 'i7' }], { now: NOW }).needFollowUp, 1);
});

test('matching works on any shared key, with a 1 second clock skew allowance', () => {
  const at = Date.parse(hoursAgo(30));
  const click = [{ eventType: 'checkout_start', receivedAt: new Date(at).toISOString(), sessionId: 's8' }];
  const orderAt = (ms) => [{ status: 'paid', timestamp: new Date(at + ms).toISOString(), sessionId: 's8' }];
  assert.equal(buildReport(click, orderAt(-900), { now: NOW }).paid, 1);
  assert.equal(buildReport(click, orderAt(-1500), { now: NOW }).needFollowUp, 1);
});

test('negative or zero hours fall back to 24, a later parseable time field is used, internal traffic is skipped', () => {
  const click = { eventType: 'checkout_start', receivedAt: 'garbage', timestamp: hoursAgo(30), installId: 'i9' };
  assert.equal(buildReport([click], [], { now: NOW, hours: -5 }).thresholdHours, 24);
  assert.equal(buildReport([click], [], { now: NOW, hours: 0 }).needFollowUp, 1);
  const internal = { eventType: 'checkout_start', receivedAt: hoursAgo(30), installId: 'i10', isExternal: false };
  assert.equal(buildReport([internal], [], { now: NOW }).checkoutClicks, 0);
});
