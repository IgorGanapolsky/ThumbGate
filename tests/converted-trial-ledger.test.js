'use strict';

// A trial checkout leaves a $0 revenue row. Once the trial is paid, the Stripe-backed readers save the
// first payment so ledger-only views count the sale.
// Design: docs/designs/2026-12-29-save-converted-trial-revenue.md

const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'converted-trial-'));
const paths = {
  _TEST_API_KEYS_PATH: path.join(dir, 'api-keys.json'),
  _TEST_FUNNEL_LEDGER_PATH: path.join(dir, 'funnel-events.jsonl'),
  _TEST_REVENUE_LEDGER_PATH: path.join(dir, 'revenue-events.jsonl'),
  _TEST_TRIAL_EMAIL_LEDGER_PATH: path.join(dir, 'trial-emails.jsonl'),
  _TEST_LOCAL_CHECKOUT_SESSIONS_PATH: path.join(dir, 'local-checkout-sessions.json'),
  // The loader can merge a fallback ledger into these fixtures, so point those at the temp directory too.
  _TEST_THUMBGATE_FALLBACK_FEEDBACK_DIR: path.join(dir, 'fallback'),
  _TEST_LEGACY_FEEDBACK_DIR: path.join(dir, 'legacy'),
};
Object.assign(process.env, paths, {
  THUMBGATE_FEEDBACK_DIR: path.join(dir, 'feedback'),
  THUMBGATE_PLAUSIBLE_DISABLE: '1',
  THUMBGATE_ALLOW_INSECURE: 'true',
  THUMBGATE_TRIAL_LIMIT: '0',
  STRIPE_SECRET_KEY: 'sk_test_fake',
  THUMBGATE_ALLOW_UNSIGNED_STRIPE_WEBHOOKS: '1',
});
for (const name of ['STRIPE_WEBHOOK_SECRET', 'RESEND_API_KEY', 'THUMBGATE_RESEND_API_KEY', 'THUMBGATE_OWNER_EMAILS']) {
  delete process.env[name];
}

const billing = require('../scripts/billing');
const { buildReport } = require('../scripts/checkout-follow-up');

const DAY = 86400;
const now = Math.floor(Date.now() / 1000);
const paidAt = now - 6 * DAY;
const paidAtIso = new Date(paidAt * 1000).toISOString();
const revenuePath = paths._TEST_REVENUE_LEDGER_PATH;

let session;
let invoice;
let order = 0; // the webhook remembers each order it handled, so every test sells a new one

const stripeClient = {
  subscriptions: { retrieve: async () => ({ id: 'sub_1', status: 'trialing', trial_end: paidAt }) },
  checkout: { sessions: { list: async () => ({ data: [session], has_more: false }) } },
  invoices: { list: async () => ({ data: [invoice], has_more: false }) },
};

const listing = () => billing.listStripeCompletedCheckoutOrders({ stripeClient });
const rows = () => (fs.existsSync(revenuePath)
  ? fs.readFileSync(revenuePath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
  : []);
const savedRows = () => rows().filter((row) => row.metadata?.convertedTrial);
const revenue = (options) => billing.getBusinessAnalytics(options).revenue;

beforeEach(() => {
  for (const file of Object.values(paths)) fs.rmSync(file, { force: true });
  delete process.env.THUMBGATE_OWNER_EMAILS;
  billing.resetPublicPaidOrdersCache();
  billing._setStripeClient(stripeClient);
  order += 1;
  session = {
    id: `cs_live_trial${order}`,
    mode: 'subscription',
    status: 'complete',
    payment_status: 'no_payment_required',
    amount_total: 0,
    currency: 'usd',
    livemode: true,
    created: now - 20 * DAY,
    customer: 'cus_1',
    subscription: 'sub_1',
    customer_details: { email: 'buyer@northwind.dev' },
    metadata: { planId: 'team', seatCount: '3', sessionId: 'web_abc', installId: 'inst_1' },
  };
  invoice = {
    id: 'in_1',
    amount_paid: 1900,
    currency: 'usd',
    created: paidAt,
    status_transitions: { paid_at: paidAt },
    subscription: 'sub_1',
  };
});

after(() => fs.rmSync(dir, { recursive: true, force: true }));

async function startTrial() {
  await billing.handleWebhook(Buffer.from(JSON.stringify({
    type: 'checkout.session.completed',
    livemode: session.livemode,
    data: { object: session },
  })), '');
  assert.equal(rows().filter((row) => row.amountCents === 0).length, 1, 'the webhook records the $0 row');
}

const readPublicCount = () => billing.countStripeVerifiedPaidOrdersLive({ reconcile: listing });

test('a paid trial counts once in the ledger-only views', async () => {
  await startTrial();
  billing.appendFunnelEvent({ stage: 'acquisition', event: 'page_view', evidence: 'visit_1', metadata: {} });
  assert.equal(revenue().paidOrders, 0);
  assert.equal(billing.getFunnelAnalytics().conversionRates.acquisitionToPaid, 0);

  await readPublicCount();

  assert.equal(revenue().paidOrders, 1);
  assert.equal(revenue().bookedRevenueCents, 1900);
  assert.equal(revenue().latestPaidAt, paidAtIso);
  const summary = billing.getBillingSummary().revenue;
  assert.equal(summary.paidOrders, 1);
  assert.equal(summary.bookedRevenueCents, 1900);
  assert.equal(billing.getFunnelAnalytics().conversionRates.acquisitionToPaid, 1);
});

test('the billing summary read saves the payment too', async () => {
  await startTrial();
  const summaries = await billing.getBillingSummariesLive({ all: {} }, {
    listStripeReconciledRevenueEventsFn: async () => [],
    listStripeCheckoutOrdersFn: listing,
    listStripeCheckoutSessionDepthFn: async () => null,
  });
  assert.equal(summaries.all.revenue.paidOrders, 1);
  assert.equal(savedRows().length, 1);
  assert.equal(revenue().paidOrders, 1);
});

test('a second read saves nothing more, and a duplicate row counts once', async () => {
  await startTrial();
  await readPublicCount();
  billing.resetPublicPaidOrdersCache();
  await readPublicCount();
  assert.equal(savedRows().length, 1);

  // A second later, because the loader already drops byte-identical lines before anything is collapsed.
  const [saved] = savedRows();
  fs.appendFileSync(revenuePath, `${JSON.stringify({ ...saved, timestamp: new Date((paidAt + 1) * 1000).toISOString() })}\n`);
  assert.equal(revenue().paidOrders, 1);
  assert.equal(revenue().bookedRevenueCents, 1900);
});

test('the saved row holds no seat count and no email', async () => {
  await startTrial();
  await readPublicCount();
  const [row] = savedRows();
  assert.equal(row.orderId, session.id);
  assert.equal(row.amountKnown, true);
  assert.equal(row.metadata.seatCount, undefined);
  assert.equal(row.metadata.invoiceId, 'in_1');
  assert.equal(row.metadata.subscriptionId, 'sub_1');
  assert.equal(row.planId, 'team');
  assert.doesNotMatch(JSON.stringify(row), /northwind/);
});

test('a window that holds the trial start but not the payment counts nothing', async () => {
  await startTrial();
  await readPublicCount();
  const early = rows().map((row) => (row.amountCents === 0
    ? { ...row, timestamp: new Date(session.created * 1000).toISOString() } : row));
  fs.writeFileSync(revenuePath, early.map((row) => JSON.stringify(row)).join('\n') + '\n');
  const beforePayment = new Date((paidAt - DAY) * 1000).toISOString();
  assert.equal(revenue({ window: '30d', now: beforePayment }).paidOrders, 0);
});

test('no $0 row from our own webhook means nothing is written', async () => {
  await readPublicCount();
  assert.equal(fs.existsSync(revenuePath), false);
});

test('the owner\'s trial and a test-mode trial are not saved', async () => {
  process.env.THUMBGATE_OWNER_EMAILS = 'buyer@northwind.dev';
  await startTrial();
  await readPublicCount();
  assert.equal(savedRows().length, 0);

  delete process.env.THUMBGATE_OWNER_EMAILS;
  session.livemode = false;
  billing.resetPublicPaidOrdersCache();
  await readPublicCount();
  assert.equal(savedRows().length, 0);
  assert.equal(revenue().paidOrders, 0);
});

test('a failed save does not break the read', async (t) => {
  await startTrial();
  const append = fs.appendFileSync;
  t.mock.method(fs, 'appendFileSync', (file, ...rest) => {
    if (file === revenuePath) throw new Error('disk full');
    return append(file, ...rest);
  });
  const logged = t.mock.method(console, 'error', () => {});
  const count = await readPublicCount();
  assert.equal(count.allTime, 1);
  assert.equal(savedRows().length, 0);
  assert.ok(logged.mock.calls.some((call) => call.arguments.join(' ').includes(`converted trial not saved: ${session.id}`)));
});

test('the saved row, the live order and the live charge are one sale', async () => {
  await startTrial();
  await readPublicCount();
  const charge = {
    provider: 'stripe',
    event: 'stripe_charge_reconciled',
    status: 'paid',
    timestamp: paidAtIso,
    orderId: 'ch_1',
    customerId: 'cus_1',
    amountCents: 1900,
    currency: 'usd',
    livemode: true,
    metadata: { chargeId: 'ch_1', stripeReconciled: true },
  };
  const summaries = await billing.getBillingSummariesLive({ all: {} }, {
    listStripeReconciledRevenueEventsFn: async () => [charge],
    listStripeCheckoutOrdersFn: listing,
    listStripeCheckoutSessionDepthFn: async () => null,
  });
  assert.equal(summaries.all.revenue.paidOrders, 1);
  assert.equal(summaries.all.revenue.bookedRevenueCents, 1900);
});

test('a checkout click made during the trial stays on the follow-up list', async () => {
  await startTrial();
  await readPublicCount();
  const click = {
    eventType: 'checkout_start',
    installId: 'inst_1',
    receivedAt: new Date(Date.now() + 3600000).toISOString(),
  };
  // Date the saved payment after the click, as a conversion that follows it would be.
  const later = rows().map((row) => (row.metadata?.convertedTrial
    ? { ...row, timestamp: new Date(Date.now() + 7200000).toISOString() } : row));
  const report = buildReport([click], later, { now: Date.now() + 3 * DAY * 1000 });
  assert.equal(report.needFollowUp, 1);
});

test('a lost $0 confirmation does not turn the trial start into a sale', async () => {
  // A real checkout carries its traffic source, which is what lets a funnel record become a revenue row.
  session.metadata.utmSource = 'website';
  await startTrial();
  await readPublicCount();
  const funnel = fs.readFileSync(paths._TEST_FUNNEL_LEDGER_PATH, 'utf8').split('\n').filter(Boolean)
    .filter((line) => !line.includes('checkout_paid_confirmed'));
  fs.writeFileSync(paths._TEST_FUNNEL_LEDGER_PATH, `${funnel.join('\n')}\n`);
  // Put the trial start, row and funnel records alike, before the payment window.
  const started = new Date(session.created * 1000).toISOString();
  const backdate = (file, pick) => fs.writeFileSync(file, fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)
    .map((line) => JSON.parse(line))
    .map((row) => JSON.stringify(pick(row) ? { ...row, timestamp: started } : row)).join('\n') + '\n');
  backdate(revenuePath, (row) => row.amountCents === 0);
  backdate(paths._TEST_FUNNEL_LEDGER_PATH, () => true);

  const beforePayment = new Date((paidAt - DAY) * 1000).toISOString();
  assert.equal(revenue({ window: '30d', now: beforePayment }).paidOrders, 0);
  assert.equal(revenue().paidOrders, 1);
});

test('a payment that settles days after its charge is still one sale', async () => {
  await startTrial();
  await readPublicCount();
  const charge = {
    provider: 'stripe',
    event: 'stripe_charge_reconciled',
    status: 'paid',
    timestamp: new Date((paidAt - 5 * DAY) * 1000).toISOString(),
    orderId: 'ch_late',
    customerId: 'cus_1',
    amountCents: 1900,
    currency: 'usd',
    livemode: true,
    metadata: { chargeId: 'ch_late', invoiceId: 'in_1', stripeReconciled: true },
  };
  const summaries = await billing.getBillingSummariesLive({ all: {} }, {
    listStripeReconciledRevenueEventsFn: async () => [charge],
    listStripeCheckoutOrdersFn: async () => { throw new Error('listing down'); },
    listStripeCheckoutSessionDepthFn: async () => null,
  });
  assert.equal(summaries.all.revenue.paidOrders, 1);
  assert.equal(summaries.all.revenue.bookedRevenueCents, 1900);
});

test('a shared invoice beats an equal charge that only matches by time', async () => {
  await startTrial();
  await readPublicCount();
  // A second paid trial by the same buyer for the same amount, whose charge settled five days later.
  const [first] = savedRows();
  fs.appendFileSync(revenuePath, `${JSON.stringify({
    ...first,
    orderId: 'cs_live_second',
    evidence: 'cs_live_second',
    timestamp: new Date((paidAt + 5 * DAY) * 1000).toISOString(),
    metadata: { ...first.metadata, sessionId: 'cs_live_second', invoiceId: 'in_2' },
  })}\n`);
  const charge = (id, invoiceId) => ({
    provider: 'stripe',
    event: 'stripe_charge_reconciled',
    status: 'paid',
    timestamp: paidAtIso,
    orderId: id,
    customerId: 'cus_1',
    amountCents: 1900,
    currency: 'usd',
    livemode: true,
    metadata: { chargeId: id, invoiceId, stripeReconciled: true },
  });
  for (const charges of [[charge('ch_b', 'in_2'), charge('ch_a', 'in_1')], [charge('ch_a', 'in_1'), charge('ch_b', 'in_2')]]) {
    const summaries = await billing.getBillingSummariesLive({ all: {} }, {
      listStripeReconciledRevenueEventsFn: async () => charges,
      listStripeCheckoutOrdersFn: async () => { throw new Error('listing down'); },
      listStripeCheckoutSessionDepthFn: async () => null,
    });
    assert.equal(summaries.all.revenue.paidOrders, 2);
    assert.equal(summaries.all.revenue.bookedRevenueCents, 3800);
  }
});
