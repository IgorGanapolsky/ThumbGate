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

billing._setStripeClient({
  prices: activePrices(),
  checkout: { sessions: { retrieve: async (id) => sessions.get(id), list: async () => ({ data: [], has_more: false }) } },
  subscriptions: {
    retrieve: async (id) => ({ ...subscriptions.get(id) }),
    cancel: async (id) => {
      if (cancelFails) throw new Error('stripe is down');
      const sub = subscriptions.get(id);
      // Stripe refuses to cancel a subscription twice.
      if (sub.status === 'canceled') throw new Error('No such subscription');
      sub.status = 'canceled';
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
  subscriptions.set(session.subscription, { id: session.subscription, status: 'trialing' });
  return session;
}

const deliver = (session) => billing.handleWebhook(Buffer.from(JSON.stringify({
  type: 'checkout.session.completed',
  livemode: false,
  data: { object: session },
})), '');
const status = (session) => billing.getCheckoutSessionStatus(session.id);
const store = () => JSON.parse(fs.readFileSync(paths._TEST_API_KEYS_PATH, 'utf8'));
const activeCustomers = () => Object.values(store().keys).filter((k) => k.active).map((k) => k.customerId).sort();
const ledger = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');

beforeEach(() => {
  sessions = new Map();
  subscriptions = new Map();
  cancels = [];
  cancelFails = false;
  delete process.env.THUMBGATE_TRIAL_LIMIT;
  for (const file of Object.values(paths)) fs.rmSync(file, { force: true });
  fs.rmSync(path.join(dir, 'revenue-order-state'), { recursive: true, force: true });
});

after(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('one free trial per plan for each email address', () => {
  test('variants of one address hash alike; different addresses do not', () => {
    const same = ['j.doe@gmail.com', 'JDoe+again@GMail.com', ' jdoe@googlemail.com '].map(billing.trialEmailHash);
    assert.equal(new Set(same).size, 1);
    assert.equal(billing.trialEmailHash('a.b@acme.io') === billing.trialEmailHash('ab@acme.io'), false);
    assert.equal(billing.trialEmailHash(''), '');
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
        const markup = html.replace(/<script[\s\S]*?<\/script>/g, '');
        assert.doesNotMatch(markup, /Start 14-day free trial|14 days free|id="pro-trial-terms"|no card until day 14/);
        if (query.includes('team')) assert.match(html, /TRIAL\s*=\s*false/);
        if (!query.includes('team')) assert.match(html, /href="\/checkout\/pro\?billing_cycle=\w+[^"]*trial=0/);
      }
      // The public checkout asks for a confirmed human click, as the pages send it.
      const browser = { 'content-type': 'application/json', origin: base };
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

  test('a charged Pro or Team buyer is never emailed about a trial', () => {
    for (const planId of ['pro', 'team']) {
      const mail = billing._buildTrialActivationEmail({ customerEmail: 'buyer@acme.io', apiKey: 'tg_k', planId, trialing: false });
      assert.doesNotMatch(`${mail.subject}\n${mail.text}`, /trial/i);
      assert.match(mail.text, /billing portal: https:\/\/\S+\/portal/);
    }
  });
});
