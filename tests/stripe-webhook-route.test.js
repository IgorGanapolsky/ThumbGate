'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const billingModulePath = require.resolve('../scripts/billing');
const serverModulePath = require.resolve('../src/api/server');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'stripe-webhook-route-'));
const savedEnv = {
  _TEST_ORDER_EMAIL_LEDGER_PATH: process.env._TEST_ORDER_EMAIL_LEDGER_PATH,
  _TEST_TRIAL_EMAIL_LEDGER_PATH: process.env._TEST_TRIAL_EMAIL_LEDGER_PATH,
  POSTHOG_API_KEY: process.env.POSTHOG_API_KEY,
  THUMBGATE_POSTHOG_ENABLED: process.env.THUMBGATE_POSTHOG_ENABLED,
  THUMBGATE_OWNER_EMAILS: process.env.THUMBGATE_OWNER_EMAILS,
  THUMBGATE_PLAUSIBLE_DISABLE: process.env.THUMBGATE_PLAUSIBLE_DISABLE,
  RESEND_API_KEY: process.env.RESEND_API_KEY,
  THUMBGATE_ALLOW_INSECURE: process.env.THUMBGATE_ALLOW_INSECURE,
  _TEST_API_KEYS_PATH: process.env._TEST_API_KEYS_PATH,
  _TEST_FUNNEL_LEDGER_PATH: process.env._TEST_FUNNEL_LEDGER_PATH,
  _TEST_REVENUE_LEDGER_PATH: process.env._TEST_REVENUE_LEDGER_PATH,
  _TEST_LOCAL_CHECKOUT_SESSIONS_PATH: process.env._TEST_LOCAL_CHECKOUT_SESSIONS_PATH,
  STRIPE_SECRET_KEY: process.env.STRIPE_SECRET_KEY,
  STRIPE_PRICE_ID: process.env.STRIPE_PRICE_ID,
  STRIPE_WEBHOOK_SECRET: process.env.STRIPE_WEBHOOK_SECRET,
};

function restoreEnv() {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

function primeBillingEnv() {
  process.env._TEST_ORDER_EMAIL_LEDGER_PATH = path.join(tmpRoot, 'orders.jsonl');
  process.env._TEST_TRIAL_EMAIL_LEDGER_PATH = path.join(tmpRoot, 'trials.jsonl');
  process.env.THUMBGATE_ALLOW_INSECURE = 'true';
  process.env._TEST_API_KEYS_PATH = path.join(tmpRoot, 'api-keys.json');
  process.env._TEST_FUNNEL_LEDGER_PATH = path.join(tmpRoot, 'funnel-events.jsonl');
  process.env._TEST_REVENUE_LEDGER_PATH = path.join(tmpRoot, 'revenue-events.jsonl');
  process.env._TEST_LOCAL_CHECKOUT_SESSIONS_PATH = path.join(tmpRoot, 'local-checkout-sessions.json');
  process.env.STRIPE_SECRET_KEY = '';
  process.env.STRIPE_PRICE_ID = '';
  process.env.STRIPE_WEBHOOK_SECRET = '';
}

function freshBilling() {
  delete require.cache[billingModulePath];
  return require('../scripts/billing');
}

async function startServerWithBillingOverrides(overrides = {}, env = {}) {
  primeBillingEnv();
  Object.assign(process.env, env);
  delete require.cache[serverModulePath];
  const billing = freshBilling();
  Object.assign(billing, overrides);
  const { startServer } = require('../src/api/server');
  return startServer({ port: 0 });
}

function postWebhook(port, pathname, body, signature = 't=1,v1=deadbeef') {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: pathname,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
        'stripe-signature': signature,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({
          status: res.statusCode,
          body: text ? JSON.parse(text) : null,
        });
      });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

test.after(() => {
  restoreEnv();
  delete require.cache[billingModulePath];
  delete require.cache[serverModulePath];
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('verifyWebhookSignature accepts Stripe rotation headers with multiple v1 digests', () => {
  primeBillingEnv();
  process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_rotation';
  const billing = freshBilling();
  const rawBody = '{"id":"evt_rotation"}';
  const timestamp = Math.floor(Date.now() / 1000);
  const payload = `${timestamp}.${rawBody}`;
  const validDigest = crypto
    .createHmac('sha256', process.env.STRIPE_WEBHOOK_SECRET)
    .update(payload)
    .digest('hex');

  const signature = `t=${timestamp},v1=${'0'.repeat(64)},v1=${validDigest}`;
  assert.equal(billing.verifyWebhookSignature(rawBody, signature), true);
});

test('billing webhook returns 400 when Stripe verification fails after precheck', async (t) => {
  const handle = await startServerWithBillingOverrides({
    verifyWebhookSignature: () => true,
    handleWebhook: async () => ({ handled: false, reason: 'invalid_signature', error: 'Stripe SDK rejected payload' }),
  });

  t.after(async () => {
    await new Promise((resolve) => handle.server.close(resolve));
    restoreEnv();
    delete require.cache[billingModulePath];
    delete require.cache[serverModulePath];
  });

  const response = await postWebhook(handle.port, '/v1/billing/webhook', '{"id":"evt_invalid"}');
  assert.equal(response.status, 400);
  assert.match(response.body.detail, /Stripe SDK rejected payload/);
});

test('billing webhook returns 200 for handled Stripe events', async (t) => {
  const handle = await startServerWithBillingOverrides({
    verifyWebhookSignature: () => true,
    handleWebhook: async () => ({ handled: true, action: 'provisioned_api_key' }),
  });

  t.after(async () => {
    await new Promise((resolve) => handle.server.close(resolve));
    restoreEnv();
    delete require.cache[billingModulePath];
    delete require.cache[serverModulePath];
  });

  const response = await postWebhook(handle.port, '/v1/billing/webhook', '{"id":"evt_valid"}');
  assert.equal(response.status, 200);
  assert.equal(response.body.handled, true);
  assert.equal(response.body.action, 'provisioned_api_key');
});

test('legacy Stripe webhook returns 400 when signature verification fails', async (t) => {
  const handle = await startServerWithBillingOverrides({
    verifyWebhookSignature: () => false,
  });

  t.after(async () => {
    await new Promise((resolve) => handle.server.close(resolve));
    restoreEnv();
    delete require.cache[billingModulePath];
    delete require.cache[serverModulePath];
  });

  const response = await postWebhook(
    handle.port,
    '/webhook/stripe',
    JSON.stringify({ id: 'evt_legacy_invalid', type: 'checkout.session.completed', data: { object: {} } }),
  );
  assert.equal(response.status, 400);
  assert.match(response.body.detail, /could not be verified/i);
});

test('legacy Stripe webhook returns 200 for verified tracked events', async (t) => {
  const handle = await startServerWithBillingOverrides({
    verifyWebhookSignature: () => true,
  });

  t.after(async () => {
    await new Promise((resolve) => handle.server.close(resolve));
    restoreEnv();
    delete require.cache[billingModulePath];
    delete require.cache[serverModulePath];
  });

  const response = await postWebhook(
    handle.port,
    '/webhook/stripe',
    JSON.stringify({
      id: 'evt_legacy_valid',
      type: 'checkout.session.completed',
      data: {
        object: {
          customer_email: 'buyer@example.com',
          amount_total: 1900,
          currency: 'usd',
          subscription: 'sub_123',
        },
      },
    }),
  );
  assert.equal(response.status, 200);
  assert.equal(response.body.received, true);
  assert.equal(response.body.event_type, 'checkout.session.completed');
});

test('signed paid Checkout reports once, without exposing the receipt or delaying fulfillment', { timeout: 10000 }, async (t) => {
  const posts = [];
  const key = ['phc', 'fixture_ingestion_token_not_real'].join('_');
  const secret = 'whsec_fixture';
  t.mock.method(global, 'fetch', (url, init) => {
    if (url === 'https://us.i.posthog.com/capture/') {
      posts.push(init);
      if (posts.length === 1) return new Promise(() => {});
      if (posts.length === 2) return Promise.reject(new Error('offline'));
      throw new Error('unavailable');
    }
    return Promise.resolve(new Response('{}'));
  });
  const handle = await startServerWithBillingOverrides({}, {
    POSTHOG_API_KEY: key, THUMBGATE_POSTHOG_ENABLED: '1', STRIPE_SECRET_KEY: 'sk_test_fixture', STRIPE_WEBHOOK_SECRET: secret,
    THUMBGATE_PLAUSIBLE_DISABLE: '1', RESEND_API_KEY: '', THUMBGATE_OWNER_EMAILS: 'owner@widget.invalid',
  });
  t.after(async () => {
    await new Promise((resolve) => handle.server.close(resolve));
    restoreEnv();
    delete require.cache[billingModulePath];
    delete require.cache[serverModulePath];
  });
  async function deliver(id, fields = {}, type = 'checkout.session.completed') {
    const object = {
      id: 'cs_live_' + id, livemode: true, payment_status: 'paid', mode: 'payment',
      amount_total: 1900, currency: 'usd', customer: 'cus_private', customer_email: 'buyer@widget.invalid',
      metadata: { planId: 'pro', utmSource: 'pricing', traceId: 'private' }, ...fields,
    };
    const raw = JSON.stringify({ id: 'evt_' + id, type, livemode: true, data: { object } });
    const ts = Math.floor(Date.now() / 1000);
    const sig = crypto.createHmac('sha256', secret).update(ts + '.' + raw).digest('hex');
    const response = await postWebhook(handle.port, '/v1/billing/webhook', raw, 't=' + ts + ',v1=' + sig);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal(response.body.handled, true);
    return response.body;
  }
  assert.equal((await deliver('later', { payment_status: 'unpaid' })).action, 'payment_pending');
  await deliver('trial', { mode: 'subscription', payment_status: 'no_payment_required' });
  await deliver('free', { amount_total: 0 });
  await deliver('sandbox', { livemode: false });
  await deliver('internal', { customer_details: { email: 'owner@widget.invalid' } });
  await deliver('unknown', { customer_email: '' });
  delete process.env.POSTHOG_API_KEY;
  const baseline = await deliver('disabled');
  assert.equal(posts.length, 0);
  process.env.POSTHOG_API_KEY = key;
  process.env.THUMBGATE_POSTHOG_ENABLED = '0';
  assert.deepEqual(await deliver('flag_off'), baseline);
  delete process.env.THUMBGATE_POSTHOG_ENABLED;
  assert.deepEqual(await deliver('flag_unset'), baseline);
  assert.equal(posts.length, 0);
  process.env.THUMBGATE_POSTHOG_ENABLED = '1';
  assert.deepEqual(await deliver('confirmed'), baseline);
  await deliver('confirmed');
  // Each newly recorded paid session sends stripe_paid plus the checkout_completed funnel step.
  const paidPosts = () => posts.map((post) => JSON.parse(post.body)).filter((body) => body.event === 'stripe_paid');
  const completedPosts = () => posts.map((post) => JSON.parse(post.body)).filter((body) => body.event === 'checkout_completed');
  assert.equal(posts.length, 2);
  assert.equal(paidPosts().length, 1);
  assert.equal(completedPosts().length, 1);
  const paidIndex = posts.findIndex((post) => JSON.parse(post.body).event === 'stripe_paid');
  const payload = paidPosts()[0];
  assert.equal(posts[paidIndex].method, 'POST');
  assert.equal(payload.event, 'stripe_paid');
  assert.equal(payload.properties.is_test, false);
  assert.equal(payload.api_key, key);
  assert.equal(payload.uuid, 'cd958a26-8c61-5a38-82e2-12a456bc7311');
  assert.equal(payload.properties.distinct_id, '0404ae5796bef5cb39e832ab87b8d71e7ff5f1374b26e067b1f6107b8e6db93f');
  const { plan, amount, currency, source } = payload.properties;
  assert.deepEqual({ plan, amount, currency, source }, { plan: 'pro', amount: 1900, currency: 'usd', source: 'pricing' });
  assert.deepEqual(await deliver('later', { metadata: { planId: 'pro', billingCycle: 'annual' } }, 'checkout.session.async_payment_succeeded'), baseline);
  await deliver('later');
  assert.equal(posts.length, 4);
  assert.equal(paidPosts()[1].properties.plan, 'pro_annual');
  assert.equal(completedPosts()[1].properties.plan, 'pro_annual');
  assert.notEqual(paidPosts()[1].uuid, payload.uuid);
  assert.notEqual(completedPosts()[0].uuid, payload.uuid);
  assert.deepEqual(completedPosts()[0].properties, payload.properties);
  assert.deepEqual(await deliver('throws', { metadata: { planId: 'private', source: 'someone@widget.invalid' } }), baseline);
  assert.equal(posts.length, 6);
  assert.doesNotMatch(JSON.stringify(posts), /cs_live_|cus_|private|@|whsec_|sk_test/);
  if (!posts[paidIndex].signal.aborted) await new Promise((resolve) => posts[paidIndex].signal.addEventListener('abort', resolve, { once: true }));
  assert.equal(posts[paidIndex].signal.reason.name, 'TimeoutError');
});
