'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { activePrices } = require('./helpers/fake-stripe-prices');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'stripe-abandonment-fix-'));
const feedbackDir = path.join(tmpRoot, 'feedback');
fs.mkdirSync(feedbackDir, { recursive: true });

const savedEnv = {};
const TEST_ENV = {
  _TEST_API_KEYS_PATH: path.join(tmpRoot, 'api-keys.json'),
  _TEST_FUNNEL_LEDGER_PATH: path.join(tmpRoot, 'funnel-events.jsonl'),
  _TEST_REVENUE_LEDGER_PATH: path.join(tmpRoot, 'revenue-events.jsonl'),
  _TEST_LOCAL_CHECKOUT_SESSIONS_PATH: path.join(tmpRoot, 'local-checkout-sessions.json'),
  _TEST_TRIAL_EMAIL_LEDGER_PATH: path.join(tmpRoot, 'trial-emails.jsonl'),
  THUMBGATE_FEEDBACK_DIR: feedbackDir,
  THUMBGATE_API_KEY: 'tg_test_abandonment_fix_key',
  THUMBGATE_PUBLIC_APP_ORIGIN: 'https://thumbgate.ai',
  THUMBGATE_PLAUSIBLE_DISABLE: '1',
  // This file opens many sessions from one address; the burst limit itself is tested in checkout-human-gate.test.js.
  THUMBGATE_CHECKOUT_BURST_MAX: '1000',
  THUMBGATE_CHECKOUT_GLOBAL_MAX: '1000',
  STRIPE_SECRET_KEY: 'sk_test_mock_abandonment_fix',
};

for (const [k, v] of Object.entries(TEST_ENV)) {
  savedEnv[k] = process.env[k];
  process.env[k] = v;
}

const createdStripePayloads = [];
let forceNextStripeError = null;

class MockStripe {
  constructor() {
    this.products = {
      list: async () => ({
        data: [{ id: 'prod_pro_active', name: 'ThumbGate Pro', active: true }],
      }),
    };
    this.prices = activePrices();
    this.checkout = {
      sessions: {
        create: async (payload) => {
          createdStripePayloads.push(payload);
          if (forceNextStripeError) {
            const err = forceNextStripeError;
            forceNextStripeError = null;
            throw err;
          }
          const idx = createdStripePayloads.length;
          return {
            id: `cs_test_fix_${idx}`,
            url: `https://checkout.stripe.com/c/pay/cs_test_fix_${idx}`,
          };
        },
      },
    };
  }
}

const stripeResolvedPath = require.resolve('stripe');
const originalStripeCache = require.cache[stripeResolvedPath];
require.cache[stripeResolvedPath] = {
  id: stripeResolvedPath,
  filename: stripeResolvedPath,
  loaded: true,
  exports: MockStripe,
};

const billing = require('../scripts/billing');
const { startServer } = require('../src/api/server');

const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const BROWSER_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';

function rawBrowserGet(url, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    http
      .get(
        url,
        {
          headers: {
            'user-agent': BROWSER_UA,
            accept: BROWSER_ACCEPT,
            'sec-fetch-mode': 'navigate',
            'sec-fetch-dest': 'document',
            ...extraHeaders,
          },
        },
        (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => {
            resolve({
              status: res.statusCode,
              location: res.headers.location || '',
              body: Buffer.concat(chunks).toString('utf8'),
            });
          });
        },
      )
      .on('error', reject);
  });
}

function rawRequest(method, url, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          location: res.headers.location || '',
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

function fetchClickToken(origin) {
  return rawRequest('POST', `${origin}/v1/checkout/click-token`, {
    headers: { 'content-type': 'application/json', origin, accept: '*/*', 'user-agent': BROWSER_UA },
    body: JSON.stringify({ buttonId: 'pro_checkout_direct_stripe', landingPage: '/pricing' }),
  }).then((res) => JSON.parse(res.body).token);
}

// A person clicks the Pro button: page JS fetches a single-use token, then the form POSTs it.
async function rawBrowserPost(origin, pathAndQuery, form = {}, extraHeaders = {}) {
  const token = await fetchClickToken(origin);
  return rawBrowserPostWithToken(origin, pathAndQuery, { ...form, click_token: token }, extraHeaders);
}

function rawBrowserPostWithToken(origin, pathAndQuery, form, extraHeaders = {}) {
  const body = new URLSearchParams(form).toString();
  return rawRequest('POST', `${origin}${pathAndQuery}`, {
    headers: {
      'user-agent': BROWSER_UA,
      accept: BROWSER_ACCEPT,
      'sec-fetch-mode': 'navigate',
      'sec-fetch-dest': 'document',
      'content-type': 'application/x-www-form-urlencoded',
      'content-length': Buffer.byteLength(body),
      ...extraHeaders,
    },
    body,
  });
}

describe('Stripe checkout conversion & Payment Link / Annual routing fixes', () => {
  let handle;
  let origin = '';

  before(async () => {
    handle = await startServer({ port: 0, host: '127.0.0.1' });
    origin = `http://127.0.0.1:${handle.port}`;
  });

  after(async () => {
    if (handle) handle.server.close();
    if (originalStripeCache) require.cache[stripeResolvedPath] = originalStripeCache;
    else delete require.cache[stripeResolvedPath];
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('populates real Pro value differentiators and refund assurance on Stripe Checkout line items', () => {
    const monthlyPayload = billing._buildCheckoutSessionPayload({
      successUrl: 'https://thumbgate.ai/success?session_id={CHECKOUT_SESSION_ID}',
      cancelUrl: 'https://thumbgate.ai/cancel',
      customerEmail: 'dev@acme.io',
      checkoutMetadata: { planId: 'pro', billingCycle: 'monthly', traceId: 'tr_monthly' },
    });
    assert.match(monthlyPayload.line_items[0].price_data.product_data.description, /Unlimited learned gates/);
    assert.match(monthlyPayload.line_items[0].price_data.product_data.description, /instant Pro API key/);
    assert.match(monthlyPayload.line_items[0].price_data.product_data.description, /7-day refund/);

    const annualPayload = billing._buildCheckoutSessionPayload({
      successUrl: 'https://thumbgate.ai/success?session_id={CHECKOUT_SESSION_ID}',
      cancelUrl: 'https://thumbgate.ai/cancel',
      checkoutMetadata: { planId: 'pro', billingCycle: 'annual', traceId: 'tr_annual' },
    });
    assert.equal(annualPayload.line_items[0].price_data.unit_amount, 14900);
    assert.equal(annualPayload.line_items[0].price_data.recurring.interval, 'year');
    assert.match(annualPayload.line_items[0].price_data.product_data.description, /Annual Pro \(save \$79\/yr\)/);

    const teamPayload = billing._buildCheckoutSessionPayload({
      successUrl: 'https://thumbgate.ai/success',
      cancelUrl: 'https://thumbgate.ai/cancel',
      checkoutMetadata: { planId: 'team', billingCycle: 'monthly', traceId: 'tr_team' },
    });
    assert.match(teamPayload.line_items[0].price_data.product_data.description, /Shared Pre-Action Checks/);
    assert.equal(teamPayload.line_items[0].quantity, 5);
    assert.deepEqual(teamPayload.line_items[0].adjustable_quantity, { enabled: true, minimum: 5, maximum: 100 });
    assert.equal(monthlyPayload.line_items[0].adjustable_quantity, undefined);
    assert.equal(annualPayload.line_items[0].adjustable_quantity, undefined);
  });

  it('creates dynamic $19/mo and $149/yr Stripe Checkout Sessions with /success and /cancel URLs on human /go/pro-direct and /go/pro-annual', async () => {
    const startIdx = createdStripePayloads.length;

    const monthlyRes = await rawBrowserPost(origin, '/go/pro-direct', { utm_source: 'homepage', customer_email: 'buyer@acme.io' });
    assert.equal(monthlyRes.status, 303);
    assert.match(monthlyRes.location, /^https:\/\/checkout\.stripe\.com\/c\/pay\/cs_test_fix_/);
    const monthlyCreated = createdStripePayloads[startIdx];
    // Charged by the verified configured price id (amount and interval are checked
    // against the page before the session opens), not as a new inline price.
    assert.equal(monthlyCreated.line_items[0].price, billing.CONFIG.STRIPE_PRICE_ID_PRO_MONTHLY);
    assert.equal(monthlyCreated.line_items[0].price_data, undefined);
    assert.equal(monthlyCreated.customer_email, 'buyer@acme.io');
    assert.match(monthlyCreated.success_url, /\/success\?session_id=\{CHECKOUT_SESSION_ID\}/);
    assert.match(monthlyCreated.cancel_url, /\/cancel\?/);

    const annualRes = await rawBrowserPost(origin, '/go/pro-annual', { utm_source: 'pricing' });
    assert.equal(annualRes.status, 303);
    assert.match(annualRes.location, /^https:\/\/checkout\.stripe\.com\/c\/pay\/cs_test_fix_/);
    const annualCreated = createdStripePayloads[startIdx + 1];
    assert.equal(annualCreated.line_items[0].price, billing.CONFIG.STRIPE_PRICE_ID_PRO_ANNUAL);
    assert.equal(annualCreated.line_items[0].price_data, undefined);

    const annualQueryRes = await rawBrowserPost(origin, '/go/pro-direct', { plan_id: 'pro', billing_cycle: 'annual' });
    assert.equal(annualQueryRes.status, 303);
    assert.equal(annualCreated.metadata.utmCampaign, 'pro_annual_149');
    assert.equal(annualCreated.metadata.ctaId, 'pro_checkout_annual_stripe');
    assert.equal(createdStripePayloads[startIdx + 2].line_items[0].price, billing.CONFIG.STRIPE_PRICE_ID_PRO_ANNUAL);

    const beforeProbe = createdStripePayloads.length;
    const probeRes = await rawBrowserPost(origin, '/go/pro-direct?probe=1');
    assert.equal(probeRes.status, 302);
    assert.equal(createdStripePayloads.length, beforeProbe, 'probe=1 must not mint a dynamic Stripe session');

    forceNextStripeError = new Error('Stripe network down');
    const fallbackRes = await rawBrowserPost(origin, '/go/pro-direct');
    assert.equal(fallbackRes.status, 302);
    assert.match(fallbackRes.location, /\/checkout\/pro/, 'a Stripe failure sends the visitor to the confirm page');
    assert.doesNotMatch(fallbackRes.location, /buy\.stripe\.com/, 'never to a static Payment Link');

    const bareGet = await rawBrowserGet(`${origin}/go/pro-direct`);
    assert.equal(bareGet.status, 302);
    assert.match(bareGet.location, /\/checkout\/pro/, 'a bare GET never opens a session');
  });

  it('tags direct sessions with their entry route and refuses a replayed click token', async () => {
    const startIdx = createdStripePayloads.length;

    const first = await rawBrowserPost(origin, '/go/pro-direct', { utm_source: 'pricing' });
    assert.equal(first.status, 303);
    assert.match(first.location, /^https:\/\/checkout\.stripe\.com\//);
    assert.equal(createdStripePayloads.length, startIdx + 1);
    assert.equal(createdStripePayloads[startIdx].metadata.entryRoute, 'go:pro-direct');
    assert.equal(createdStripePayloads[startIdx].metadata.uaClass, 'browser');
    assert.equal(createdStripePayloads[startIdx].metadata.buttonId, 'pro_checkout_direct_stripe');
    assert.equal(createdStripePayloads[startIdx].metadata.landingPage, '/pricing');

    // Reusing the same single-use token (a double click, or a replay) opens nothing.
    const token = await fetchClickToken(origin);
    const once = await rawBrowserPostWithToken(origin, '/go/pro-annual', { utm_source: 'pricing', click_token: token });
    assert.equal(once.status, 303);
    const replay = await rawBrowserPostWithToken(origin, '/go/pro-annual', { utm_source: 'pricing', click_token: token });
    assert.equal(replay.status, 302);
    assert.match(replay.location, /\/checkout\/pro/);
    assert.equal(createdStripePayloads.length, startIdx + 2, 'a replayed token must not open another Stripe session');
  });

  it('rapid checkout guard flags only repeat hits from one requester inside the window', () => {
    const { createRapidCheckoutGuard, checkoutRequesterKey } = require('../scripts/bot-detection');
    const guard = createRapidCheckoutGuard({ windowMs: 20000 });
    const key = checkoutRequesterKey({ 'x-forwarded-for': '1.2.3.4, 10.0.0.1', 'user-agent': 'Chrome' });
    assert.equal(key, '1.2.3.4|Chrome');
    assert.equal(checkoutRequesterKey({ 'user-agent': 'Chrome' }), null);
    assert.equal(guard.hit(key, 0), false);
    assert.equal(guard.hit(key, 3000), true);
    assert.equal(guard.hit(key, 40000), false);
    assert.equal(guard.hit('5.6.7.8|Chrome', 40001), false);
    assert.equal(guard.hit(null, 40002), false);
  });

  it('renders annual $149/yr view on /checkout/pro?billing_cycle=annual and routes /pricing Pro CTAs to 1-click /go/pro-direct', async () => {
    const annualIntent = await rawBrowserGet(`${origin}/checkout/pro?plan_id=pro&billing_cycle=annual`);
    assert.equal(annualIntent.status, 200);
    assert.match(annualIntent.body, /Start ThumbGate Pro Annual/);
    assert.match(annualIntent.body, /\$149<small>\/yr<\/small>/);
    assert.match(annualIntent.body, /Pay \$149\/yr with Stripe/);
    assert.match(annualIntent.body, /<form action="\/go\/pro-annual" method="POST"/);
    // #5606 made /checkout/pro one Pay button: the "not buying today?" survey is gone on purpose.
    assert.doesNotMatch(annualIntent.body, /<details class="objection-box"/);
    assert.match(annualIntent.body, /we refund your first payment within 7 days/);

    const pricingHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'pricing.html'), 'utf8');
    assert.doesNotMatch(pricingHtml, /href="\/go\/pro-direct/);
    assert.doesNotMatch(pricingHtml, /href="\/go\/pro-annual/);
    assert.match(pricingHtml, /<a[^>]*href="\/checkout\/pro"[^>]*data-cta-id="pricing_pro_checkout"/);
    assert.doesNotMatch(pricingHtml, /action="\/go\/diagnostic-pay"/);
  });
});
