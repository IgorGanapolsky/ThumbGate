'use strict';

// AGENT-3851: the owner console's money section lists each checkout session of the past 30 days with its source, plan
// and outcome, read from Stripe alone, with bots and the owner left out and no email or customer id in the output.

process.env.NODE_ENV = 'test';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { checkoutLogRow, checkoutOutcome, collectMoney } = require('../scripts/owner-admin');

const nowSeconds = Math.floor(Date.now() / 1000);
const session = (extra) => ({
  id: `cs_${Math.random().toString(36).slice(2)}`,
  object: 'checkout.session',
  created: nowSeconds - 3600,
  success_url: 'https://thumbgate.ai/success',
  mode: 'subscription',
  amount_total: 1900,
  currency: 'usd',
  status: 'expired',
  payment_status: 'unpaid',
  metadata: { uaClass: 'browser', ipClass: 'unknown', planId: 'pro', utmSource: 'cli', utmMedium: 'first_block', utmCampaign: 'first_block_upsell', referrer: 'https://github.com/IgorGanapolsky/ThumbGate?tab=readme', landingPage: '/checkout/pro?utm_source=cli' },
  ...extra,
});

test('each outcome is named from Stripe status alone', () => {
  assert.equal(checkoutOutcome({ status: 'complete', payment_status: 'paid' }), 'paid');
  assert.equal(checkoutOutcome({ status: 'complete', payment_status: 'no_payment_required' }), 'completed_no_charge');
  assert.equal(checkoutOutcome({ status: 'complete', payment_status: 'unpaid' }), 'payment_pending');
  assert.equal(checkoutOutcome({ status: 'open', payment_status: 'unpaid' }), 'open');
  // The site sets the email before Stripe sees the buyer, so an email never makes an expired session look engaged.
  assert.equal(checkoutOutcome({ status: 'expired', payment_status: 'unpaid', customer_details: { email: 'a@b.co' } }), 'not_paid');
  assert.equal(checkoutOutcome({ status: 'expired', payment_status: 'unpaid' }), 'not_paid');
});

test('a row carries source, plan and outcome, and never the email or customer', () => {
  const row = checkoutLogRow(session({ customer: 'cus_secret', customer_details: { email: 'buyer@example.com' } }), 'person');
  assert.equal(row.source, 'cli');
  assert.equal(row.medium, 'first_block');
  assert.equal(row.campaign, 'first_block_upsell');
  assert.equal(row.referrerHost, 'github.com');
  assert.equal(row.landingPath, '/checkout/pro');
  assert.equal(row.plan, 'pro');
  assert.equal(row.amount, 1900);
  assert.equal(row.currency, 'USD');
  assert.equal(row.outcome, 'not_paid');
  assert.match(row.why, /did not pay/);
  assert.ok(!/entered/i.test(row.why), 'never claims the buyer typed anything');
  const text = JSON.stringify(row);
  assert.ok(!text.includes('buyer@example.com') && !text.includes('cus_secret'), 'no personal data');
});

test('a referrer that is not a URL, or the unknown sentinel, is dropped, never echoed', () => {
  const bad = checkoutLogRow(session({ metadata: { uaClass: 'browser', ipClass: 'unknown', referrer: 'buyer@example.com', landingPage: 'unknown' } }), 'person');
  assert.equal(bad.referrerHost, null);
  assert.equal(bad.landingPath, null);
  assert.ok(!JSON.stringify(bad).includes('buyer@example.com'));
  const unknown = checkoutLogRow(session({ metadata: { uaClass: 'browser', ipClass: 'unknown', referrer: 'unknown' } }), 'person');
  assert.equal(unknown.referrerHost, null);
});

test('collectMoney lists people and unclassified sessions, newest first, and leaves bots and the owner out', async () => {
  const rows = [
    session({ created: nowSeconds - 7200, status: 'complete', payment_status: 'paid', metadata: { uaClass: 'browser', ipClass: 'unknown', utmSource: 'website', planId: 'pro' } }),
    session({ created: nowSeconds - 600 }),
    session({ created: nowSeconds - 300, metadata: { uaClass: 'bot', utmSource: 'website' } }),
    session({ created: nowSeconds - 200, customer_email: 'owner@thumbgate.test' }),
    session({ created: nowSeconds - 100, metadata: {} }),
    session({ created: nowSeconds - 50, metadata: { uaClass: 'browser', ipClass: 'agent' } }),
    session({ created: nowSeconds - 48, metadata: { uaClass: 'browser', ipClass: 'unknown', visitAutomated: 'yes' } }),
    session({ created: nowSeconds - 45, metadata: { uaClass: 'browser', ipClass: 'agent', visitAutomated: 'yes' } }),
    session({ created: nowSeconds - 40, status: 'complete', payment_status: 'paid', metadata: { uaClass: 'browser', ipClass: 'agent' } }),
  ];
  const page = (data) => ({ data, has_more: false });
  const stripe = {
    checkout: { sessions: { list: async (params) => page(params.status === 'complete' ? rows.filter((r) => r.status === 'complete') : rows) } },
    subscriptions: { list: async () => page([]) },
    invoices: { list: async () => page([]) },
  };
  const feedbackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-checkout-log-'));
  try {
    const result = await collectMoney({
      getStripeClient: () => stripe,
      getOwnerEmails: () => ['owner@thumbgate.test'],
      feedbackDir,
      moneyCacheMs: 0,
      lastGoodMs: 0,
      telemetryCacheMs: 0,
      getBillingSummaryLive: async () => ({ leads: {} }),
      loadKeyStore: () => ({ keys: {} }),
      resolveCheckoutProvisioningGrant: () => ({ kind: 'subscription' }),
    });
    const log = result.data.checkoutLog30d;
    assert.ok(log, 'checkout log present');
    assert.equal(log.total, 6, 'bots, automated browsers and owner left out, AI agents listed, paid or not');
    assert.deepEqual(log.rows.map((r) => [r.who, r.evidence.label, r.outcome]), [
      ['buyer', 'buyer', 'paid'],
      ['ai_agent', 'ai_agent', 'not_paid'],
      ['ai_agent', 'ai_agent', 'not_paid'],
      ['not_classified', 'unsure', 'not_paid'],
      ['person', 'person_or_agent', 'not_paid'],
      ['person', 'buyer', 'paid'],
    ]);
    assert.deepEqual(log.evidenceCounts, { buyer: 2, person_or_agent: 1, automated: 2, own_test: 1, unsure: 1, ai_agent: 2 });
    assert.equal(Object.values(result.data.channels || {}).reduce((sum, c) => sum + (c.checkoutStarts30d || 0), 0), 3, 'an AI agent is not a start');
    assert.equal(log.rows[4].source, 'cli');
    assert.equal(log.rows[5].source, 'website');
  } finally {
    fs.rmSync(feedbackDir, { recursive: true, force: true });
  }
});
