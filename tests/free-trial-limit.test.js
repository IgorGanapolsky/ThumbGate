'use strict';

// One free trial per plan for each email address (docs/designs/2026-12-28-one-free-trial-per-email.md).

const { test, describe, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trial-limit-'));
const paths = {
  _TEST_API_KEYS_PATH: path.join(dir, 'api-keys.json'),
  _TEST_FUNNEL_LEDGER_PATH: path.join(dir, 'funnel-events.jsonl'),
  _TEST_REVENUE_LEDGER_PATH: path.join(dir, 'revenue-events.jsonl'),
  _TEST_TRIAL_EMAIL_LEDGER_PATH: path.join(dir, 'trial-emails.jsonl'),
  _TEST_LOCAL_CHECKOUT_SESSIONS_PATH: path.join(dir, 'local-checkout-sessions.json'),
};
Object.assign(process.env, paths, {
  THUMBGATE_FEEDBACK_DIR: path.join(dir, 'feedback'),
  THUMBGATE_PLAUSIBLE_DISABLE: '1',
  THUMBGATE_ALLOW_INSECURE: 'true',
  STRIPE_SECRET_KEY: 'sk_test_fake',
  THUMBGATE_ALLOW_UNSIGNED_STRIPE_WEBHOOKS: '1',
});
for (const name of ['STRIPE_WEBHOOK_SECRET', 'RESEND_API_KEY', 'THUMBGATE_RESEND_API_KEY', 'THUMBGATE_TRIAL_LIMIT', 'THUMBGATE_PRO_TRIAL', 'THUMBGATE_TEAM_TRIAL']) {
  delete process.env[name];
}

const billing = require('../scripts/billing');
const { activePrices } = require('./helpers/fake-stripe-prices');

let sessions;
let subscriptions;
let cancels;
let cancelFails;
let cancelParams;

billing._setStripeClient({
  prices: activePrices(),
  checkout: { sessions: {
    retrieve: async (id, params) => {
      const session = sessions.get(id);
      if (!params?.expand?.includes('subscription')) return session;
      return { ...session, subscription: { ...subscriptions.get(session.subscription) } };
    },
    list: async () => ({ data: [], has_more: false }),
  } },
  subscriptions: {
    retrieve: async (id, params) => {
      const sub = { ...subscriptions.get(id) };
      // Stripe returns only the customer's id unless the caller asks to expand it.
      if (sub.customer && !params?.expand?.includes('customer')) sub.customer = sub.customer.id;
      return sub;
    },
    cancel: async (id, params) => {
      cancelParams.set(id, params);
      if (cancelFails) throw new Error('stripe is down');
      const sub = subscriptions.get(id);
      // Stripe refuses to cancel a subscription twice.
      if (sub.status === 'canceled') throw new Error('No such subscription');
      Object.assign(sub, { status: 'canceled', cancellation_details: params?.cancellation_details });
      cancels.push(id);
      return { ...sub };
    },
  },
});

const metadataFor = (checkoutMetadata) => billing._buildCheckoutSessionPayload({
  successUrl: 'https://thumbgate.ai/success',
  cancelUrl: 'https://thumbgate.ai/cancel',
  checkoutMetadata,
}).metadata;

function order(n, email, overrides = {}) {
  const session = {
    id: `cs_test_trialorder${n}`,
    mode: 'subscription',
    status: 'complete',
    payment_status: 'no_payment_required',
    amount_total: 0,
    currency: 'usd',
    created: Math.floor(Date.now() / 1000),
    customer: `cus_${n}`,
    subscription: `sub_${n}`,
    customer_details: { email },
    metadata: metadataFor({ planId: 'pro' }),
    ...overrides,
  };
  sessions.set(session.id, session);
  subscriptions.set(session.subscription, { id: session.subscription, status: 'trialing', trial_start: session.created, trial_end: session.created + 14 * 86400 });
  return session;
}

const deliver = (session) => billing.handleWebhook(Buffer.from(JSON.stringify({
  type: 'checkout.session.completed',
  livemode: false,
  data: { object: session },
})), '');
const status = (session) => billing.getCheckoutSessionStatus(session.id);
// Stripe ends the subscription, then tells us.
async function endSubscription(n, endedAt = Math.floor(Date.now() / 1000)) {
  Object.assign(subscriptions.get(`sub_${n}`), { status: 'canceled', ended_at: endedAt });
  await billing.handleWebhook(Buffer.from(JSON.stringify({
    type: 'customer.subscription.deleted',
    created: endedAt,
    data: { object: { id: `sub_${n}`, customer: `cus_${n}` } },
  })), '');
}
// A cancel we stopped waiting for reaches Stripe after all, with whatever we sent.
async function landCancel(n) {
  subscriptions.get(`sub_${n}`).cancellation_details = cancelParams.get(`sub_${n}`)?.cancellation_details;
  await endSubscription(n);
}
const store = () => JSON.parse(fs.readFileSync(paths._TEST_API_KEYS_PATH, 'utf8'));
const activeCustomers = () => Object.values(store().keys).filter((k) => k.active).map((k) => k.customerId).sort();
const ledger = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');

beforeEach(() => {
  sessions = new Map();
  subscriptions = new Map();
  cancels = [];
  cancelFails = false;
  cancelParams = new Map();
  delete process.env.THUMBGATE_TRIAL_LIMIT;
  billing._resetTrialBackfillCache();
  for (const file of Object.values(paths)) fs.rmSync(file, { force: true });
  fs.rmSync(path.join(dir, 'revenue-order-state'), { recursive: true, force: true });
});

after(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('one free trial per plan for each email address', () => {
  const LEGACY_SHA256_JDOE = '910789803908d9ab8a57b28ff0af7ab81b9607356aef6f18d8499eb1489ed8ab';
  const LEGACY_SHA256_LEGACY = 'c56e083d206777137f17f8fefa845399958fa7f6d99b206d39ec80252af843a5';
  const LEGACY_SHA256_OWNER = 'f007dfe9ea16b1eb7b36198419e9cae8c6cf6f20d85f944d6e13e723866f4dbb';
  const LEGACY_SHA256_TRIAL = '78860d72853c1212403ef735f842c58124399a8c7b2e0a21a1f41576cab4017e';
  const LEGACY_SHA256_MISSING = '22f80b892a19097eec9cdac781df24ea6bbe2d5bf2a9cd6fcd79a99fbe083795';

  test('variants of one address hash alike; different addresses do not', () => {
    const same = ['j.doe@gmail.com', 'JDoe+again@GMail.com', ' jdoe@googlemail.com '].map(billing.trialEmailHash);
    assert.equal(new Set(same).size, 1);
    assert.match(same[0], /^[0-9a-f]{64}$/);
    assert.notEqual(same[0], LEGACY_SHA256_JDOE);
    assert.equal(billing.trialEmailHash('a.b@acme.io') === billing.trialEmailHash('ab@acme.io'), false);
    assert.equal(billing.trialEmailHash(''), '');
  });

  test('seeded legacy record + key backfills to s1, blocks repeat order, preserves original order, and is idempotent', async (t) => {
    const warns = [];
    t.mock.method(console, 'warn', (msg) => warns.push(String(msg)));
    const oldKey = `pro:${LEGACY_SHA256_LEGACY}`;
    const s1Key = `pro:s1:${billing.trialEmailHash('legacy@acme.io')}`;
    const orig = order(98, 'legacy@acme.io', { id: 'cs_test_legacy_order', customer: 'cus_98', subscription: 'sub_98' });
    fs.writeFileSync(paths._TEST_API_KEYS_PATH, JSON.stringify({
      keys: {
        tg_legacy_orig: {
          customerId: 'cus_98',
          customerEmail: 'legacy@acme.io',
          active: true,
          subscriptionId: 'sub_98',
          fulfilledOrderIds: ['cs_test_legacy_order'],
        },
      },
      orders: {},
      freeTrials: { [oldKey]: { orderId: 'cs_test_legacy_order', at: '2026-12-29T00:45:00.000Z' } },
    }));
    const repeat = order(99, 'Legacy+new@acme.io');
    const hook = await deliver(repeat);
    assert.deepEqual(hook, { handled: true, action: 'trial_already_used' });
    assert.deepEqual(cancels, ['sub_99']);

    const afterBackfill = store();
    assert.equal(afterBackfill.freeTrials[oldKey], undefined);
    assert.equal(afterBackfill.freeTrials[s1Key].orderId, 'cs_test_legacy_order');

    const own = await status(orig);
    assert.equal(own.apiKey, 'tg_legacy_orig');
    assert.equal(own.keyWithheldReason, undefined);

    const repeat2 = order(100, 'legacy+third@acme.io');
    assert.equal((await status(repeat2)).keyWithheldReason, 'trial_already_used');
    assert.equal(warns.filter((w) => w.includes('freeTrials backfill:')).length, 1);
  });

  test('trial email log wins over key store email and skips empty rows; rotated disabled key works as fallback', async (t) => {
    t.mock.method(console, 'warn', () => {});
    const oldTrialKey = `pro:${LEGACY_SHA256_TRIAL}`;
    const oldRotatedKey = `pro:${LEGACY_SHA256_OWNER}`;
    fs.writeFileSync(paths._TEST_TRIAL_EMAIL_LEDGER_PATH, [
      JSON.stringify({ sessionId: 'cs_log_wins', customerEmail: '   ', status: 'skipped' }),
      JSON.stringify({ sessionId: 'cs_log_wins', email: 'trial@acme.io', status: 'sent' }),
    ].join('\n') + '\n');
    fs.writeFileSync(paths._TEST_API_KEYS_PATH, JSON.stringify({
      keys: {
        tg_active_diff_email: {
          customerId: 'cus_existing',
          customerEmail: 'different@acme.io',
          active: true,
          fulfilledOrderIds: ['cs_log_wins'],
        },
        tg_rotated_disabled: {
          customerId: 'cus_rot',
          customerEmail: 'owner@acme.io',
          active: false,
          subscriptionId: 'sub_rot',
          fulfilledOrderIds: ['cs_rotated_order'],
        },
      },
      freeTrials: {
        [oldTrialKey]: { orderId: 'cs_log_wins', at: '2026-12-29T00:50:00.000Z' },
        [oldRotatedKey]: { orderId: 'cs_rotated_order', at: '2026-12-29T00:51:00.000Z' },
      },
    }));

    assert.equal((await deliver(order(101, 'Trial+2@acme.io'))).action, 'trial_already_used');
    assert.equal((await deliver(order(102, 'Owner+2@acme.io'))).action, 'trial_already_used');

    const migrated = store().freeTrials;
    assert.equal(migrated[oldTrialKey], undefined);
    assert.equal(migrated[`pro:s1:${billing.trialEmailHash('trial@acme.io')}`].orderId, 'cs_log_wins');
    assert.equal(migrated[`pro:s1:${billing.trialEmailHash('owner@acme.io')}`].orderId, 'cs_rotated_order');
  });

  test('concurrent webhook + status race from legacy record, collision keeps earlier record, and ended original order still wins', async (t) => {
    t.mock.method(console, 'warn', () => {});
    const oldKey = `pro:${LEGACY_SHA256_LEGACY}`;
    const s1Key = `pro:s1:${billing.trialEmailHash('legacy@acme.io')}`;
    const orig = order(103, 'legacy@acme.io', { id: 'cs_orig_ended', customer: 'cus_103', subscription: 'sub_103' });
    subscriptions.get('sub_103').status = 'canceled';
    fs.writeFileSync(paths._TEST_API_KEYS_PATH, JSON.stringify({
      keys: {
        tg_orig_ended: {
          customerId: 'cus_103',
          customerEmail: 'legacy@acme.io',
          active: false,
          subscriptionId: 'sub_103',
          fulfilledOrderIds: ['cs_orig_ended'],
        },
      },
      freeTrials: {
        [oldKey]: { orderId: 'cs_orig_ended', at: '2026-12-28T10:00:00.000Z' },
        [s1Key]: { orderId: 'cs_newer_collision', at: '2026-12-29T10:00:00.000Z' },
      },
    }));

    const repeat = order(104, 'legacy+race@acme.io');
    const [hook, page] = await Promise.all([deliver(repeat), status(repeat)]);
    assert.equal(hook.action, 'trial_already_used');
    assert.equal(page.keyWithheldReason, 'trial_already_used');
    assert.equal(store().freeTrials[s1Key].orderId, 'cs_orig_ended');
    // Replaying the ended original order checks isRepeatTrialOrder and must NOT read trial_already_used.
    assert.equal((await status(orig)).keyWithheldReason, undefined);
  });

  test('unresolvable legacy record is kept, logged by count only without addresses, and steady-state skips re-scans until ledger changes', async (t) => {
    const warns = [];
    t.mock.method(console, 'warn', (msg) => warns.push(String(msg)));
    const unresolvedKey = `pro:${LEGACY_SHA256_MISSING}`;
    fs.writeFileSync(paths._TEST_API_KEYS_PATH, JSON.stringify({
      keys: {},
      freeTrials: {
        [unresolvedKey]: { orderId: 'cs_no_address_anywhere', at: '2026-12-29T00:55:00.000Z' },
      },
    }));

    assert.ok((await status(order(105, 'someone1@acme.io'))).apiKey);
    assert.ok((await status(order(106, 'someone2@acme.io'))).apiKey);
    assert.equal(store().freeTrials[unresolvedKey].orderId, 'cs_no_address_anywhere');
    const backfillWarns = warns.filter((w) => w.includes('freeTrials backfill:'));
    assert.equal(backfillWarns.length, 1);
    assert.match(backfillWarns[0], /migrated=0, unresolved=1/);
    assert.doesNotMatch(backfillWarns[0], /@/);

    // Appending the missing address to the trial ledger later invalidates the signature and migrates it.
    fs.appendFileSync(paths._TEST_TRIAL_EMAIL_LEDGER_PATH, `${JSON.stringify({ sessionId: 'cs_no_address_anywhere', customerEmail: 'missing@acme.io', status: 'sent' })}\n`);
    assert.equal((await deliver(order(107, 'Missing+repeat@acme.io'))).action, 'trial_already_used');
    assert.equal(store().freeTrials[unresolvedKey], undefined);
    assert.equal(store().freeTrials[`pro:s1:${billing.trialEmailHash('missing@acme.io')}`].orderId, 'cs_no_address_anywhere');
  });

  test('canceledSubscription early return persists migrated s1 keys without recording refused new email', async (t) => {
    t.mock.method(console, 'warn', () => {});
    const oldKey = `pro:${LEGACY_SHA256_LEGACY}`;
    fs.writeFileSync(paths._TEST_API_KEYS_PATH, JSON.stringify({
      keys: {
        tg_legacy_orig: {
          customerId: 'cus_98',
          customerEmail: 'legacy@acme.io',
          active: true,
          fulfilledOrderIds: ['cs_test_legacy_order'],
        },
      },
      canceledSubscriptions: { sub_canceled: { customerId: 'cus_cancel', disabledAt: '2026-12-29T01:00:00.000Z' } },
      freeTrials: { [oldKey]: { orderId: 'cs_test_legacy_order', at: '2026-12-29T00:45:00.000Z' } },
    }));

    const res = billing.provisionApiKey('cus_cancel', {
      customerEmail: 'blocked-new@acme.io',
      orderId: 'cs_cancel_new',
      subscriptionId: 'sub_canceled',
      freeTrial: 'pro',
    });
    assert.equal(res.reason, 'subscription_cancelled');
    const saved = store().freeTrials;
    assert.equal(saved[oldKey], undefined);
    assert.equal(saved[`pro:s1:${billing.trialEmailHash('legacy@acme.io')}`].orderId, 'cs_test_legacy_order');
    assert.equal(saved[`pro:s1:${billing.trialEmailHash('blocked-new@acme.io')}`], undefined);
  });

  test('checkout marks free trials and honours trial=0 even with a trial length', () => {
    assert.equal(metadataFor({ planId: 'pro' }).freeTrial, 'true');
    assert.equal(metadataFor({ planId: 'team' }).freeTrial, 'true');
    const payNow = billing._buildCheckoutSessionPayload({
      successUrl: 'https://thumbgate.ai/success',
      cancelUrl: 'https://thumbgate.ai/cancel',
      checkoutMetadata: { planId: 'pro', trial: '0', trial_period_days: '7', freeTrial: 'true' },
    });
    assert.equal(payNow.subscription_data, undefined);
    assert.equal(payNow.metadata.freeTrial, undefined);
    assert.match(billing._buildCheckoutSessionPayload({
      successUrl: 'https://thumbgate.ai/success', cancelUrl: 'https://thumbgate.ai/cancel', checkoutMetadata: { planId: 'pro' },
    }).custom_text.submit.message, /One free trial per plan for each email address/);
  });

  test('a second trial is canceled, gets no key, and is not counted', async () => {
    const first = order(1, 'buyer@acme.io');
    const other = order(3, 'someone@acme.io');
    await deliver(first);
    await deliver(other);
    const before = { funnel: ledger(paths._TEST_FUNNEL_LEDGER_PATH), revenue: ledger(paths._TEST_REVENUE_LEDGER_PATH) };

    const repeat = order(2, 'Buyer+2@Acme.io');
    const hook = await deliver(repeat);
    assert.deepEqual(hook, { handled: true, action: 'trial_already_used' });
    assert.deepEqual(cancels, ['sub_2']);
    assert.equal(ledger(paths._TEST_FUNNEL_LEDGER_PATH), before.funnel);
    assert.equal(ledger(paths._TEST_REVENUE_LEDGER_PATH), before.revenue);
    assert.doesNotMatch(ledger(paths._TEST_TRIAL_EMAIL_LEDGER_PATH), /cs_test_trialorder2/);

    const page = await status(repeat);
    assert.equal(page.apiKey, null);
    assert.equal(page.keyWithheldReason, 'trial_already_used');
    assert.equal(page.payNowPath, '/checkout/pro?trial=0&plan_id=pro&billing_cycle=monthly&seat_count=1');
    assert.deepEqual(activeCustomers(), ['cus_1', 'cus_3']);
  });

  test('replaying the order that used the trial keeps its key', async () => {
    const first = order(1, 'buyer@acme.io');
    await deliver(first);
    await deliver(first);
    const page = await status(first);
    assert.ok(page.apiKey);
    assert.equal(page.keyWithheldReason, undefined);
    assert.deepEqual(cancels, []);
  });

  test('a Team repeat keeps its seats in the pay-now link', async () => {
    const team = () => ({ metadata: metadataFor({ planId: 'team', seatCount: 5 }) });
    await deliver(order(1, 'lead@acme.io', team()));
    const page = await status(order(2, 'lead@acme.io', team()));
    assert.equal(page.payNowPath, '/checkout/pro?trial=0&plan_id=team&billing_cycle=monthly&seat_count=5');
  });

  test('a Pro trial does not block a Team trial, and a second Team trial is refused', async () => {
    const team = () => ({ metadata: metadataFor({ planId: 'team', seatCount: 3 }) });
    await deliver(order(1, 'lead@acme.io'));
    assert.ok((await status(order(2, 'lead@acme.io', team()))).apiKey);
    assert.equal((await status(order(3, 'Lead+x@acme.io', team()))).keyWithheldReason, 'trial_already_used');
    assert.deepEqual(cancels, ['sub_3']);
  });

  test('a former paying customer and a refused buyer can both buy', async () => {
    const paid = (n) => order(n, 'back@acme.io', {
      payment_status: 'paid',
      amount_total: 1900,
      metadata: metadataFor({ planId: 'pro', trial: '0' }),
    });
    await deliver(order(1, 'back@acme.io'));
    await deliver(paid(2));
    billing.disableCustomerKeys('cus_2', { subscriptionId: 'sub_2' });
    assert.equal((await status(order(3, 'back@acme.io'))).keyWithheldReason, 'trial_already_used');
    assert.ok((await status(paid(4))).apiKey);
    assert.deepEqual(cancels, ['sub_3']);
  });

  test('a session that was not marked as a free trial is never refused', async () => {
    await deliver(order(1, 'buyer@acme.io'));
    const paid = order(2, 'buyer@acme.io', { payment_status: 'paid', amount_total: 1900, metadata: { planId: 'pro' } });
    assert.ok((await status(paid)).apiKey);
    assert.deepEqual(cancels, []);
  });

  test('the key is issued when the repeat trial cannot or must not be canceled', async (t) => {
    t.mock.method(console, 'warn', () => {});
    await deliver(order(1, 'buyer@acme.io'));

    cancelFails = true;
    assert.ok((await status(order(2, 'buyer@acme.io'))).apiKey);
    cancelFails = false;

    const carded = order(3, 'buyer@acme.io');
    subscriptions.get('sub_3').default_payment_method = 'pm_1';
    assert.ok((await status(carded)).apiKey);

    const active = order(4, 'buyer@acme.io');
    subscriptions.get('sub_4').status = 'active';
    assert.ok((await status(active)).apiKey);
    assert.deepEqual(cancels, []);
  });

  test('a cancel that lands after the key was issued still says why and where to subscribe', async (t) => {
    t.mock.method(console, 'warn', () => {});
    const first = order(1, 'buyer@acme.io');
    await deliver(first);
    const late = order(2, 'buyer@acme.io');
    // First processed a day after the trial began, say after a slow webhook retry.
    subscriptions.get('sub_2').trial_start -= 86400;
    cancelFails = true; // no answer in time, and the subscription still reads as trialing
    assert.ok((await status(late)).apiKey);

    await endSubscription(1);
    await landCancel(2);

    const reload = await status(late);
    assert.equal(reload.apiKey, null);
    assert.equal(reload.keyWithheldReason, 'trial_already_used');
    assert.equal(reload.payNowPath, '/checkout/pro?trial=0&plan_id=pro&billing_cycle=monthly&seat_count=1');
    // The order that used the free trial is not a repeat: its ended trial is reported as before.
    const own = await status(first);
    assert.equal(own.apiKey, null);
    assert.equal(own.keyWithheldReason, undefined);
  });

  test('a checkout webhook that follows a late cancel counts no sale', async (t) => {
    t.mock.method(console, 'warn', () => {});
    await deliver(order(1, 'buyer@acme.io'));
    const late = order(2, 'buyer@acme.io');
    cancelFails = true;
    assert.ok((await status(late)).apiKey);
    await landCancel(2);
    const before = { funnel: ledger(paths._TEST_FUNNEL_LEDGER_PATH), revenue: ledger(paths._TEST_REVENUE_LEDGER_PATH) };

    // The webhook session carries only the subscription id.
    assert.deepEqual(await deliver(late), { handled: true, action: 'trial_already_used' });
    assert.equal(ledger(paths._TEST_FUNNEL_LEDGER_PATH), before.funnel);
    assert.equal(ledger(paths._TEST_REVENUE_LEDGER_PATH), before.revenue);
  });

  test('an inactive key alone is never read as a refused trial', async (t) => {
    t.mock.method(console, 'warn', () => {});
    await deliver(order(1, 'buyer@acme.io'));
    const carded = order(2, 'buyer@acme.io');
    subscriptions.get('sub_2').default_payment_method = 'pm_1';
    const issued = (await status(carded)).apiKey;
    assert.equal(billing.rotateApiKey(issued).rotated, true);
    assert.equal((await status(carded)).keyWithheldReason, undefined);

    // Ending during the trial, days later, is the buyer's own cancel: they had the trial.
    await endSubscription(2, subscriptions.get('sub_2').trial_start + 5 * 86400);
    assert.equal((await status(carded)).keyWithheldReason, undefined);
  });

  test('a repeat buyer who paid and canceled later is never told nothing was charged', async (t) => {
    t.mock.method(console, 'warn', () => {});
    await deliver(order(1, 'buyer@acme.io'));
    const paid = order(2, 'buyer@acme.io');
    subscriptions.get('sub_2').default_payment_method = 'pm_1';
    assert.ok((await status(paid)).apiKey);

    await endSubscription(2, subscriptions.get('sub_2').trial_end + 30 * 86400);

    const reload = await status(paid);
    assert.equal(reload.apiKey, null);
    assert.equal(reload.keyWithheldReason, undefined);
  });

  test('a card saved as the customer default in the billing portal is never canceled', async () => {
    await deliver(order(1, 'buyer@acme.io'));
    const paying = order(2, 'buyer+card@acme.io');
    subscriptions.get('sub_2').customer = { id: 'cus_2', invoice_settings: { default_payment_method: 'pm_portal' } };
    await deliver(paying);
    assert.deepEqual(cancels, []);
    assert.deepEqual(activeCustomers(), ['cus_1', 'cus_2']);
  });

  test('the webhook and the success page judging one repeat order both refuse it', async () => {
    await deliver(order(1, 'buyer@acme.io'));
    const repeat = order(2, 'buyer@acme.io');
    const [hook, page] = await Promise.all([deliver(repeat), status(repeat)]);
    assert.equal(hook.action, 'trial_already_used');
    assert.equal(page.apiKey, null);
    assert.equal(page.keyWithheldReason, 'trial_already_used');
    assert.deepEqual(cancels, ['sub_2']);
    assert.deepEqual(activeCustomers(), ['cus_1']);
  });

  test('a key sign-in issued for the repeat subscription is turned off', async () => {
    await deliver(order(1, 'buyer@acme.io'));
    const { key } = billing.provisionApiKey('cus_2', { customerEmail: 'buyer@acme.io', subscriptionId: 'sub_2', entitlementKind: 'subscription', source: 'sign_in' });
    await deliver(order(2, 'buyer@acme.io'));
    assert.equal(store().keys[key].active, false);
    assert.deepEqual(activeCustomers(), ['cus_1']);
  });

  test('THUMBGATE_TRIAL_LIMIT=0 turns the limit off', async () => {
    process.env.THUMBGATE_TRIAL_LIMIT = '0';
    await deliver(order(1, 'buyer@acme.io'));
    assert.ok((await status(order(2, 'buyer@acme.io'))).apiKey);
    assert.deepEqual(cancels, []);
  });

  // These are our own pages, so cut at the literal tags instead of matching HTML with a pattern.
  const withoutScripts = (html) => html.split('<script')
    .map((part, i) => (i === 0 ? part : part.slice(part.indexOf('</script>') + '</script>'.length)))
    .join('');

  test('the trial=0 pages and checkout charge today', async () => {
    const created = [];
    const fake = billing.getStripeClient();
    fake.checkout.sessions.create = async (payload) => {
      created.push(payload);
      return { id: `cs_test_paynow${created.length}`, url: 'https://checkout.stripe.test/pay' };
    };
    const server = await require('../src/api/server').startServer({ port: 0, host: '127.0.0.1' });
    const base = `http://127.0.0.1:${server.port}`;
    try {
      for (const [query, label] of [['', 'Pay $19/mo'], ['&billing_cycle=annual', 'Pay $149/yr'], ['&plan_id=team&seat_count=3', 'Pay $']]) {
        const html = await (await fetch(`${base}/checkout/pro?trial=0${query}`)).text();
        assert.match(html, /name="trial" value="0"/);
        assert.ok(html.includes(`id="checkout-cta">${label}`), `button for ${query || 'monthly'}`);
        // The seat script carries both labels, so judge the page without its scripts.
        const markup = withoutScripts(html);
        assert.doesNotMatch(markup, /Start 14-day free trial|14 days free|id="pro-trial-terms"|no card until day 14/);
        if (query.includes('team')) assert.match(html, /TRIAL\s*=\s*false/);
        if (!query.includes('team')) assert.match(html, /href="\/checkout\/pro\?billing_cycle=\w+[^"]*trial=0/);
      }
      // The public checkout asks for a confirmed human click, as the pages send it.
      // The click token is bound to the browser that asked for it.
      const browser = { 'content-type': 'application/json', origin: base, 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15' };
      const click = await fetch(`${base}/v1/checkout/click-token`, {
        method: 'POST', headers: browser, body: JSON.stringify({ buttonId: 'trial_limit_test', landingPage: '/pricing' }),
      });
      const { token } = await click.json();
      const res = await fetch(`${base}/v1/billing/checkout`, {
        method: 'POST',
        headers: { ...browser, 'x-thumbgate-click-token': token },
        body: JSON.stringify({ planId: 'pro', billingCycle: 'monthly', trial: '0', customerEmail: 'buyer@acme.io' }),
      });
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal(created.length, 1);
      assert.equal(created[0].subscription_data, undefined);
      assert.equal(created[0].metadata.freeTrial, undefined);
    } finally {
      await new Promise((resolve) => server.server.close(resolve));
    }
  });

  test('the Pay button on a trial=0 page opens a checkout with no trial', async () => {
    const created = [];
    billing.getStripeClient().checkout.sessions.create = async (payload) => {
      created.push(payload);
      return { id: `cs_test_button${created.length}`, url: 'https://checkout.stripe.test/pay' };
    };
    const browser = {
      'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15',
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'accept-language': 'en-US,en;q=0.9',
    };
    const cases = [['', '/go/pro-direct', 'pro'], ['&billing_cycle=annual', '/go/pro-annual', 'pro'], ['&plan_id=team&seat_count=3', '/go/pro-direct', 'team']];
    for (const [query, action, planId] of cases) {
      // A new server each time: the click gate admits two checkouts a minute from one address.
      const server = await require('../src/api/server').startServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${server.port}`;
      try {
        const html = await (await fetch(`${base}/checkout/pro?trial=0${query}`, { headers: browser })).text();
        const form = /<form[^>]*action="([^"]+)"[\s\S]*?<\/form>/.exec(html);
        assert.equal(form[1], action);
        const fields = new URLSearchParams();
        for (const [, name, value] of form[0].matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"/g)) fields.set(name, value);
        // The click token is bound to the browser that asked for it.
        const { token } = await (await fetch(`${base}/v1/checkout/click-token`, {
          method: 'POST',
          headers: { ...browser, 'content-type': 'application/json', origin: base },
          body: JSON.stringify({ buttonId: 'trial_limit_test', landingPage: '/pricing' }),
        })).json();
        const before = created.length;
        // http.request, because fetch overwrites the Sec-Fetch-Mode a real form post sends.
        const status = await new Promise((resolve, reject) => {
          const req = require('node:http').request(base + action, {
            method: 'POST',
            headers: {
              ...browser,
              origin: base,
              'content-type': 'application/x-www-form-urlencoded',
              'x-thumbgate-click-token': token,
              'sec-fetch-mode': 'navigate',
              'sec-fetch-dest': 'document',
              'sec-fetch-site': 'same-origin',
              'sec-fetch-user': '?1',
            },
          }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
          req.on('error', reject);
          req.end(fields.toString());
        });
        assert.equal(created.length, before + 1, `no checkout for ${action}${query}: ${status}`);
        assert.equal(created[before].subscription_data?.trial_period_days, undefined);
        assert.equal(created[before].metadata.freeTrial, undefined);
        assert.equal(created[before].metadata.planId, planId);
      } finally {
        await new Promise((resolve) => server.server.close(resolve));
      }
    }
  });

  test('a charged Pro or Team buyer is never emailed about a trial', () => {
    for (const planId of ['pro', 'team']) {
      const mail = billing._buildTrialActivationEmail({ customerEmail: 'buyer@acme.io', apiKey: 'tg_k', planId, trialing: false });
      assert.doesNotMatch(`${mail.subject}\n${mail.text}`, /trial/i);
      assert.match(mail.text, /billing portal: https:\/\/\S+\/portal/);
    }
  });
});
