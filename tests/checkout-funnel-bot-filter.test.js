'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-funnel-bot-filter-'));
process.env.THUMBGATE_FEEDBACK_DIR = tmp;
process.env._TEST_API_KEYS_PATH = path.join(tmp, 'api-keys.json');
process.env._TEST_FUNNEL_LEDGER_PATH = path.join(tmp, 'funnel-ledger.jsonl');
process.env._TEST_REVENUE_LEDGER_PATH = path.join(tmp, 'revenue-ledger.jsonl');

const {
  classifyCheckoutSessionDepth,
  summarizeCheckoutSessionDepth,
  listStripeCheckoutSessionDepth,
  verifyPaidCheckoutSession,
  getBillingSummariesLive,
} = require('../scripts/billing');

const stripeWith = (session, error) => ({
  checkout: {
    sessions: {
      retrieve: async () => {
        if (error) throw error;
        return session;
      },
    },
  },
});

test('success visit counts only when Stripe reports the session_id paid', async () => {
  const ok = await verifyPaidCheckoutSession('cs_live_abcdefgh12345678', {
    stripeClient: stripeWith({
      id: 'cs_live_abcdefgh12345678', payment_status: 'paid', mode: 'subscription', livemode: true,
      amount_total: 1900, currency: 'usd', created: 1_800_000_000,
      metadata: { oai_oppref: 'op1', planId: 'pro' }, customer_details: { email: 'buyer@example.com' },
    }),
  });
  assert.equal(ok.verified, true);
  assert.equal(ok.reason, 'paid');
  // The trimmed facts must be enough for the ads eligibility check: a reportable session yields an event.
  assert.equal(ok.session.amount_total, 1900);
  assert.equal(ok.session.livemode, true);
  assert.equal(ok.session.metadata.oai_oppref, 'op1');
  const event = require('../scripts/openai-ads').buildCapiEvent(ok.session, {}, 1_800_000_100_000);
  assert.ok(event, 'verified session facts produce a reportable event');
  assert.equal(event.id, 'cs_live_abcdefgh12345678');

  const unpaid = await verifyPaidCheckoutSession('cs_live_abcdefgh12345678', {
    stripeClient: stripeWith({ payment_status: 'unpaid', mode: 'subscription' }),
  });
  assert.deepEqual(unpaid, { verified: false, reason: 'not_paid' });

  assert.deepEqual(await verifyPaidCheckoutSession('', { stripeClient: stripeWith({}) }), { verified: false, reason: 'missing_session_id' });
  assert.deepEqual(await verifyPaidCheckoutSession('anything', { stripeClient: stripeWith({}) }), { verified: false, reason: 'malformed_session_id' });
  assert.deepEqual(
    await verifyPaidCheckoutSession('cs_live_abcdefgh12345678', { stripeClient: stripeWith(null, new Error('No such checkout.session')) }),
    { verified: false, reason: 'unknown_session' },
  );
  assert.deepEqual(
    await verifyPaidCheckoutSession('cs_live_abcdefgh12345678', { stripeClient: stripeWith(null, new Error('socket hang up')) }),
    { verified: false, reason: 'verification_error' },
  );
});

test('checkout depth: raw sessions are not qualified, email or payment attempt is', () => {
  assert.equal(classifyCheckoutSessionDepth({ status: 'expired', payment_status: 'unpaid' }), 'raw');
  assert.equal(classifyCheckoutSessionDepth({ status: 'open', customer_details: { email: 'real.buyer@acme-widgets.dev' } }), 'identified');
  assert.equal(classifyCheckoutSessionDepth({ status: 'expired', customer_details: { email: 'probe@example.com' } }), 'raw');
  assert.equal(classifyCheckoutSessionDepth({ status: 'expired', payment_intent: 'pi_123' }), 'payment_attempt');
  assert.equal(classifyCheckoutSessionDepth({ status: 'complete', payment_status: 'paid' }), 'paid');

  const rows = [
    { event: 'checkout_session_created', evidence: 'cs_a' },
    { event: 'checkout_session_created', evidence: 'cs_b' },
    { event: 'checkout_session_created', evidence: 'cs_c' },
    { event: 'checkout_session_created', evidence: 'cs_d' },
    { event: 'something_else', evidence: 'cs_z' },
  ];
  const summary = summarizeCheckoutSessionDepth(rows, {
    status: 'ok',
    byId: { cs_a: 'raw', cs_b: 'identified', cs_c: 'payment_attempt', cs_d: 'raw' },
  });
  assert.equal(summary.basis, 'stripe_session_lookup');
  assert.equal(summary.sessionsCreated, 4);
  assert.equal(summary.raw, 2);
  assert.equal(summary.qualifiedCheckoutStarts, 2);

  const partial = summarizeCheckoutSessionDepth(rows, { status: 'partial', byId: { cs_a: 'raw' } });
  assert.equal(partial.basis, 'telemetry_heuristic');
  assert.equal(partial.unresolved, 3);
  assert.equal(summarizeCheckoutSessionDepth(rows, null).lookupStatus, 'not_requested');
});

test('listStripeCheckoutSessionDepth pages through sessions and classifies each', async () => {
  const pages = [
    { has_more: true, data: [{ id: 'cs_1', status: 'expired' }, { id: 'cs_2', status: 'expired', payment_intent: 'pi_1' }] },
    { has_more: false, data: [{ id: 'cs_3', status: 'complete', payment_status: 'paid' }] },
  ];
  const seen = [];
  const stripeClient = {
    checkout: { sessions: { list: async (params) => { seen.push(params); return pages[seen.length - 1]; } } },
  };
  const out = await listStripeCheckoutSessionDepth({ stripeClient, deadline: Date.now() + 5000 });
  assert.equal(out.status, 'ok');
  assert.equal(out.complete, true);
  assert.deepEqual(out.byId, { cs_1: 'raw', cs_2: 'payment_attempt', cs_3: 'paid' });
  assert.equal(seen[1].starting_after, 'cs_2');
});

test('billing summary counts a checkout start only after the session got past raw', async () => {
  const day = new Date().toISOString().slice(0, 10);
  const rows = ['cs_live_rawone', 'cs_live_rawtwo', 'cs_live_withemail'].map((id, i) => ({
    timestamp: `${day}T0${i + 1}:00:00.000Z`,
    stage: 'acquisition',
    event: 'checkout_session_created',
    evidence: id,
    visitorId: `visitor_${i}`,
    metadata: { visitorId: `visitor_${i}`, planId: 'pro' },
  }));
  fs.writeFileSync(process.env._TEST_FUNNEL_LEDGER_PATH, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);

  const summaries = await getBillingSummariesLive({ summary: {} }, {
    listStripeReconciledRevenueEventsFn: async () => Object.defineProperty([], 'reconciliation', { value: { status: 'ok', complete: true } }),
    listStripeCheckoutSessionDepthFn: async () => ({
      status: 'ok',
      complete: true,
      byId: { cs_live_rawone: 'raw', cs_live_rawtwo: 'raw', cs_live_withemail: 'identified' },
    }),
  });
  const { summary } = summaries;
  assert.equal(summary.checkoutSessionDepth.sessionsCreated, 3);
  assert.equal(summary.checkoutSessionDepth.raw, 2);
  assert.equal(summary.trafficMetrics.checkoutStarts, 1);
  assert.equal(summary.trafficMetrics.checkoutStartsBasis, 'stripe_session_lookup');

  const unreachable = await getBillingSummariesLive({ summary: {} }, {
    listStripeReconciledRevenueEventsFn: async () => Object.defineProperty([], 'reconciliation', { value: { status: 'ok', complete: true } }),
    listStripeCheckoutSessionDepthFn: async () => { throw new Error('stripe down'); },
  });
  assert.equal(unreachable.summary.trafficMetrics.checkoutStartsBasis, 'telemetry_heuristic');
});

test('hanging checkout depth returns partial within live budget and aborts', async () => {
  let depthSignal = null;
  const started = Date.now();
  const summaries = await getBillingSummariesLive(
    { summary: { stripeLiveBudgetMs: 60 } },
    {
      listStripeReconciledRevenueEventsFn: async () => Object.defineProperty([], 'reconciliation', { value: { status: 'ok', complete: true } }),
      listStripeCheckoutSessionDepthFn: ({ signal }) => {
        depthSignal = signal;
        return new Promise(() => {}); // hangs forever, ignores abort
      },
    },
  );
  assert.ok(Date.now() - started < 2000, 'must not hold response on hanging depth');
  assert.equal(summaries.summary.reconciliation.status, 'ok');
  assert.equal(depthSignal.aborted, true, 'budget expiry aborts underlying reads');
});

test('hanging reconciliation times out within budget with local summary', async () => {
  const started = Date.now();
  const summaries = await getBillingSummariesLive(
    { summary: { stripeLiveBudgetMs: 60, stripeReconciliationTimeoutMs: 60 } },
    {
      listStripeReconciledRevenueEventsFn: () => new Promise(() => {}),
      listStripeCheckoutSessionDepthFn: () => new Promise(() => {}),
    },
  );
  assert.ok(Date.now() - started < 2000, 'must not hold response on hanging reconciliation');
  assert.equal(summaries.summary.reconciliation.status, 'timeout');
  assert.equal(summaries.summary.reconciliation.complete, false);
  assert.ok(summaries.summary.revenue, 'local summary still returned (200 degraded, never hang)');
});
