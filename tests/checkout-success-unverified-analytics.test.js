'use strict';

// A /success visit Stripe did not confirm as paid logs checkout_success_unverified. No analytics
// reducer may count it as a paid order, a funnel "paid" stage or an AI-referred sale.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { getTelemetrySummary, TELEMETRY_FILE_NAME } = require('../scripts/telemetry-analytics');
const { summarizeActivationFunnel } = require('../scripts/activation-tracker');
const { summarizeAiAgentFunnel } = require('../scripts/ai-referrer');

const now = new Date().toISOString();
const unverified = ['missing_session_id', 'unknown_session', 'not_paid', 'verification_error'].map((reasonCode, i) => ({
  receivedAt: now,
  eventType: 'checkout_success_unverified',
  clientType: 'web',
  page: '/success',
  reasonCode,
  traceId: `trace_unverified_${i}`,
  sessionId: `session_unverified_${i}`,
  visitorId: `visitor_unverified_${i}`,
  utmSource: 'cli_nudge',
  aiSource: 'chatgpt',
}));
const verified = { ...unverified[0], eventType: 'checkout_success_page_view', traceId: 'trace_verified', sessionId: 'session_verified' };
delete verified.reasonCode;

function telemetrySummary(entries) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-unverified-'));
  try {
    fs.writeFileSync(path.join(dir, TELEMETRY_FILE_NAME), entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
    return getTelemetrySummary(dir, { window: '30d' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('telemetry summary counts no success view or paid confirmation from unverified /success visits', () => {
  const summary = telemetrySummary(unverified);
  assert.equal(summary.web.checkoutSuccessPageViews, 0);
  assert.equal(summary.web.checkoutPaidConfirmations, 0);
  assert.equal(telemetrySummary([...unverified, verified]).web.checkoutSuccessPageViews, 1, 'control: a verified view counts');
});

test('activation funnel counts no paid page view from unverified /success visits', () => {
  assert.equal(summarizeActivationFunnel(unverified).cliCheckoutPaidPageViews, 0);
  assert.equal(summarizeActivationFunnel([...unverified, verified]).cliCheckoutPaidPageViews, 1, 'control: a verified view counts');
});

test('AI-referrer funnel counts no paid order or revenue from unverified /success visits', () => {
  const out = summarizeAiAgentFunnel(unverified);
  assert.equal(out.site.paidOrders, 0);
  assert.equal(out.site.revenueUsd, 0);
  assert.equal(out.floor.paidOrders, 0);
  assert.equal(out.headline.aiInfluencedPaidOrders, 0);
  assert.equal(summarizeAiAgentFunnel([...unverified, verified]).site.paidOrders, 1, 'control: a verified view counts');
});
