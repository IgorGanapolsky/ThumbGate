'use strict';

/**
 * tests/billing.test.js
 */

const { test, describe, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const https = require('https');
const { EventEmitter } = require('events');
const { spawn } = require('node:child_process');

const { startServer } = require('../src/api/server');
const { activePrices } = require('./helpers/fake-stripe-prices');

let tmpDir;
const billingTestRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'billing-suite-'));
const testApiKeysPath = path.join(billingTestRoot, 'api-keys.json');
const testFunnelLedgerPath = path.join(billingTestRoot, 'funnel-events.jsonl');
const testRevenueLedgerPath = path.join(billingTestRoot, 'revenue-events.jsonl');
const testLocalCheckoutSessionsPath = path.join(billingTestRoot, 'local-checkout-sessions.json');
const testTrialEmailLedgerPath = path.join(billingTestRoot, 'trial-emails.jsonl');
const testFeedbackDir = path.join(billingTestRoot, 'feedback');

const savedApiKeysPath = process.env._TEST_API_KEYS_PATH;
const savedFunnelPath = process.env._TEST_FUNNEL_LEDGER_PATH;
const savedRevenuePath = process.env._TEST_REVENUE_LEDGER_PATH;
const savedLocalCheckoutSessionsPath = process.env._TEST_LOCAL_CHECKOUT_SESSIONS_PATH;
const savedTrialEmailLedgerPath = process.env._TEST_TRIAL_EMAIL_LEDGER_PATH;
const savedGithubPlanPricing = process.env.THUMBGATE_GITHUB_MARKETPLACE_PLAN_PRICES_JSON;
const savedStripeSecretKey = process.env.STRIPE_SECRET_KEY;
const savedStripePriceId = process.env.STRIPE_PRICE_ID;
const savedResendApiKey = process.env.RESEND_API_KEY;
const savedThumbGateResendApiKey = process.env.THUMBGATE_RESEND_API_KEY;
const savedFeedbackDir = process.env.THUMBGATE_FEEDBACK_DIR;
const savedTestStripeReconciledRevenueEvents = process.env._TEST_STRIPE_RECONCILED_REVENUE_EVENTS_JSON;
const savedTestLegacyFeedbackDir = process.env._TEST_LEGACY_FEEDBACK_DIR;
const savedTestRlhfFeedbackDir = process.env._TEST_THUMBGATE_FALLBACK_FEEDBACK_DIR;
const savedLegacyFeedbackDir = process.env.THUMBGATE_LEGACY_FEEDBACK_DIR;
const savedFallbackFeedbackDir = process.env.THUMBGATE_FALLBACK_FEEDBACK_DIR;
const savedPlausibleDisable = process.env.THUMBGATE_PLAUSIBLE_DISABLE;
const savedDiagnosticPaymentLinkId = process.env.THUMBGATE_DIAGNOSTIC_PAYMENT_LINK_ID;
const TEST_DIAGNOSTIC_PAYMENT_LINK_ID = 'plink_testdiagnosticbilling';

// Initial setup
process.env._TEST_API_KEYS_PATH = testApiKeysPath;
process.env._TEST_FUNNEL_LEDGER_PATH = testFunnelLedgerPath;
process.env._TEST_REVENUE_LEDGER_PATH = testRevenueLedgerPath;
process.env._TEST_LOCAL_CHECKOUT_SESSIONS_PATH = testLocalCheckoutSessionsPath;
process.env._TEST_TRIAL_EMAIL_LEDGER_PATH = testTrialEmailLedgerPath;
process.env.THUMBGATE_FEEDBACK_DIR = testFeedbackDir;
process.env.STRIPE_SECRET_KEY = '';
process.env.STRIPE_PRICE_ID = '';
delete process.env.RESEND_API_KEY;
delete process.env.THUMBGATE_RESEND_API_KEY;
delete process.env._TEST_LEGACY_FEEDBACK_DIR;
delete process.env._TEST_THUMBGATE_FALLBACK_FEEDBACK_DIR;
delete process.env.THUMBGATE_LEGACY_FEEDBACK_DIR;
delete process.env.THUMBGATE_FALLBACK_FEEDBACK_DIR;
process.env.THUMBGATE_PLAUSIBLE_DISABLE = '1';
process.env.THUMBGATE_DIAGNOSTIC_PAYMENT_LINK_ID = TEST_DIAGNOSTIC_PAYMENT_LINK_ID;

after(() => {
  process.env.STRIPE_SECRET_KEY = savedStripeSecretKey || '';
  process.env.STRIPE_PRICE_ID = savedStripePriceId || '';
  if (savedApiKeysPath === undefined) delete process.env._TEST_API_KEYS_PATH;
  else process.env._TEST_API_KEYS_PATH = savedApiKeysPath;
  if (savedFunnelPath === undefined) delete process.env._TEST_FUNNEL_LEDGER_PATH;
  else process.env._TEST_FUNNEL_LEDGER_PATH = savedFunnelPath;
  if (savedRevenuePath === undefined) delete process.env._TEST_REVENUE_LEDGER_PATH;
  else process.env._TEST_REVENUE_LEDGER_PATH = savedRevenuePath;
  if (savedLocalCheckoutSessionsPath === undefined) delete process.env._TEST_LOCAL_CHECKOUT_SESSIONS_PATH;
  else process.env._TEST_LOCAL_CHECKOUT_SESSIONS_PATH = savedLocalCheckoutSessionsPath;
  if (savedTrialEmailLedgerPath === undefined) delete process.env._TEST_TRIAL_EMAIL_LEDGER_PATH;
  else process.env._TEST_TRIAL_EMAIL_LEDGER_PATH = savedTrialEmailLedgerPath;
  if (savedGithubPlanPricing === undefined) delete process.env.THUMBGATE_GITHUB_MARKETPLACE_PLAN_PRICES_JSON;
  else process.env.THUMBGATE_GITHUB_MARKETPLACE_PLAN_PRICES_JSON = savedGithubPlanPricing;
  if (savedFeedbackDir === undefined) delete process.env.THUMBGATE_FEEDBACK_DIR;
  else process.env.THUMBGATE_FEEDBACK_DIR = savedFeedbackDir;
  if (savedResendApiKey === undefined) delete process.env.RESEND_API_KEY;
  else process.env.RESEND_API_KEY = savedResendApiKey;
  if (savedThumbGateResendApiKey === undefined) delete process.env.THUMBGATE_RESEND_API_KEY;
  else process.env.THUMBGATE_RESEND_API_KEY = savedThumbGateResendApiKey;
  if (savedTestStripeReconciledRevenueEvents === undefined) delete process.env._TEST_STRIPE_RECONCILED_REVENUE_EVENTS_JSON;
  else process.env._TEST_STRIPE_RECONCILED_REVENUE_EVENTS_JSON = savedTestStripeReconciledRevenueEvents;
  if (savedTestLegacyFeedbackDir === undefined) delete process.env._TEST_LEGACY_FEEDBACK_DIR;
  else process.env._TEST_LEGACY_FEEDBACK_DIR = savedTestLegacyFeedbackDir;
  if (savedTestRlhfFeedbackDir === undefined) delete process.env._TEST_THUMBGATE_FALLBACK_FEEDBACK_DIR;
  else process.env._TEST_THUMBGATE_FALLBACK_FEEDBACK_DIR = savedTestRlhfFeedbackDir;
  if (savedLegacyFeedbackDir === undefined) delete process.env.THUMBGATE_LEGACY_FEEDBACK_DIR;
  else process.env.THUMBGATE_LEGACY_FEEDBACK_DIR = savedLegacyFeedbackDir;
  if (savedFallbackFeedbackDir === undefined) delete process.env.THUMBGATE_FALLBACK_FEEDBACK_DIR;
  else process.env.THUMBGATE_FALLBACK_FEEDBACK_DIR = savedFallbackFeedbackDir;
  if (savedPlausibleDisable === undefined) delete process.env.THUMBGATE_PLAUSIBLE_DISABLE;
  else process.env.THUMBGATE_PLAUSIBLE_DISABLE = savedPlausibleDisable;
  if (savedDiagnosticPaymentLinkId === undefined) delete process.env.THUMBGATE_DIAGNOSTIC_PAYMENT_LINK_ID;
  else process.env.THUMBGATE_DIAGNOSTIC_PAYMENT_LINK_ID = savedDiagnosticPaymentLinkId;
  fs.rmSync(billingTestRoot, { recursive: true, force: true });
});

function setupTempStore() {
  if (fs.existsSync(testApiKeysPath)) fs.rmSync(testApiKeysPath, { force: true });
  return testApiKeysPath;
}

function cleanupTempStore() {
  if (fs.existsSync(testApiKeysPath)) fs.rmSync(testApiKeysPath, { force: true });
}

function requireFreshBilling(stripeKey = '') {
  delete require.cache[require.resolve('../scripts/billing')];
  process.env.STRIPE_SECRET_KEY = stripeKey;
  return require('../scripts/billing');
}

function provisionInChild({ keyStorePath, customerId, options }) {
  const billingPath = path.resolve(__dirname, '../scripts/billing.js');
  const source = [
    `process.env._TEST_API_KEYS_PATH=${JSON.stringify(keyStorePath)};`,
    `const billing=require(${JSON.stringify(billingPath)});`,
    `const result=billing.provisionApiKey(${JSON.stringify(customerId)},${JSON.stringify(options)});`,
    'process.stdout.write(JSON.stringify(result));',
  ].join('');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', source], {
      cwd: path.resolve(__dirname, '..'),
      env: { ...process.env, _TEST_API_KEYS_PATH: keyStorePath },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code !== 0) {
        reject(new Error(`child provisioning failed (${code}): ${stderr}`));
        return;
      }
      resolve(JSON.parse(stdout));
    });
  });
}

function clearBillingArtifacts() {
  for (const target of [testApiKeysPath, testFunnelLedgerPath, testRevenueLedgerPath, testLocalCheckoutSessionsPath, testTrialEmailLedgerPath]) {
    if (fs.existsSync(target)) fs.rmSync(target, { force: true });
  }
  fs.rmSync(testFeedbackDir, { recursive: true, force: true });
  delete process.env._TEST_STRIPE_RECONCILED_REVENUE_EVENTS_JSON;
  delete process.env.RESEND_API_KEY;
  delete process.env.THUMBGATE_RESEND_API_KEY;
}

function readLedgerEvents() {
  if (!fs.existsSync(testFunnelLedgerPath)) return [];
  return fs.readFileSync(testFunnelLedgerPath, 'utf-8').split('\n').map(l => l.trim()).filter(Boolean).map(l => JSON.parse(l));
}

function readRevenueEvents() {
  if (!fs.existsSync(testRevenueLedgerPath)) return [];
  return fs.readFileSync(testRevenueLedgerPath, 'utf-8').split('\n').map((line) => line.trim()).filter(Boolean).map((line) => JSON.parse(line));
}

function readTrialEmailRows() {
  if (!fs.existsSync(testTrialEmailLedgerPath)) return [];
  return fs.readFileSync(testTrialEmailLedgerPath, 'utf-8')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function installStripeMock(factory) {
  const stripeModuleId = require.resolve('stripe');
  const previous = require.cache[stripeModuleId];
  delete require.cache[require.resolve('../scripts/billing')];
  require.cache[stripeModuleId] = {
    id: stripeModuleId,
    filename: stripeModuleId,
    loaded: true,
    exports: factory,
  };
  return () => {
    delete require.cache[require.resolve('../scripts/billing')];
    if (previous) {
      require.cache[stripeModuleId] = previous;
    } else {
      delete require.cache[stripeModuleId];
    }
  };
}

function installHttpsRequestMock(handler) {
  const previous = https.request;
  https.request = (options, callback) => {
    const request = new EventEmitter();
    request.end = (body) => {
      handler({ options, body, callback, request });
    };
    request.destroy = (err) => {
      process.nextTick(() => request.emit('error', err));
    };
    request.setTimeout = () => request;
    return request;
  };
  return () => {
    https.request = previous;
  };
}

function emitHttpsResponse(callback, statusCode, payload) {
  const response = new EventEmitter();
  response.statusCode = statusCode;
  response.setEncoding = () => {};
  process.nextTick(() => {
    callback(response);
    response.emit('data', typeof payload === 'string' ? payload : JSON.stringify(payload));
    response.emit('end');
  });
}

function writeNewsletterSubscribers(entries) {
  const newsletterPath = path.join(testFeedbackDir, 'newsletter-subscribers.jsonl');
  fs.mkdirSync(path.dirname(newsletterPath), { recursive: true });
  fs.writeFileSync(
    newsletterPath,
    `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`,
    'utf8'
  );
  return newsletterPath;
}

test('billing attribution canonicalizes short campaign aliases before rollup', () => {
  const billing = requireFreshBilling('');
  assert.deepEqual(billing._extractAttribution({
    utmSource: 'bluesky',
    utmCampaign: 'mg27',
  }), {
    source: 'bluesky',
    medium: null,
    campaign: 'marketing_agent_governance_20260727',
    content: null,
    term: null,
    creator: null,
    community: null,
    postId: null,
    commentId: null,
    campaignVariant: null,
    offerCode: null,
    referrer: null,
    landingPath: null,
    ctaId: null,
  });
});

describe('billing.js — provisionApiKey', () => {
  let keyStorePath;
  beforeEach(() => { keyStorePath = setupTempStore(); });
  afterEach(() => { cleanupTempStore(); });

  test('generates a unique key with tg_ prefix', () => {
    const billing = requireFreshBilling('');
    assert.equal(billing._API_KEYS_PATH(), keyStorePath);
    const result = billing.provisionApiKey('cus_test_001');
    assert.ok(result.key.startsWith('tg_'));
    assert.equal(result.customerId, 'cus_test_001');
    assert.ok(JSON.parse(fs.readFileSync(keyStorePath, 'utf-8')).keys[result.key]);
  });

  test('reuses existing active key for same customerId', () => {
    const billing = requireFreshBilling('');
    const r1 = billing.provisionApiKey('cus_reuse_001');
    const r2 = billing.provisionApiKey('cus_reuse_001');
    assert.equal(r1.key, r2.key);
  });

  test('cross-process replay mints one key and applies one credit-pack order', async () => {
    const options = {
      orderId: 'cs_cross_process_replay',
      credits: 100,
      entitlementKind: 'credit_pack',
    };
    const [left, right] = await Promise.all([
      provisionInChild({ keyStorePath, customerId: 'cus_cross_process', options }),
      provisionInChild({ keyStorePath, customerId: 'cus_cross_process', options }),
    ]);

    assert.equal(left.key, right.key);
    const store = JSON.parse(fs.readFileSync(keyStorePath, 'utf8'));
    assert.equal(Object.keys(store.keys).length, 1);
    assert.equal(store.keys[left.key].remainingCredits, 100);
    assert.deepEqual(store.keys[left.key].fulfilledOrderIds, ['cs_cross_process_replay']);
  });

  test('cross-process distinct credit-pack orders cannot overwrite each other', async () => {
    const [left, right] = await Promise.all([
      provisionInChild({
        keyStorePath,
        customerId: 'cus_cross_process_distinct',
        options: { orderId: 'cs_pack_left', credits: 100, entitlementKind: 'credit_pack' },
      }),
      provisionInChild({
        keyStorePath,
        customerId: 'cus_cross_process_distinct',
        options: { orderId: 'cs_pack_right', credits: 100, entitlementKind: 'credit_pack' },
      }),
    ]);

    assert.equal(left.key, right.key);
    const metadata = JSON.parse(fs.readFileSync(keyStorePath, 'utf8')).keys[left.key];
    assert.equal(metadata.remainingCredits, 200);
    assert.deepEqual(new Set(metadata.fulfilledOrderIds), new Set(['cs_pack_left', 'cs_pack_right']));
  });

  test('subscriptions stay unlimited regardless of credit-pack ordering', () => {
    const billing = requireFreshBilling('');
    const subscriptionFirst = billing.provisionApiKey('cus_subscription_first', {
      orderId: 'cs_subscription_first',
      entitlementKind: 'subscription',
      enforceCancellationHistory: true,
    });
    const packAfter = billing.provisionApiKey('cus_subscription_first', {
      orderId: 'cs_pack_after_subscription',
      credits: 100,
      entitlementKind: 'credit_pack',
    });
    assert.equal(packAfter.key, subscriptionFirst.key);
    assert.equal(packAfter.remainingCredits, null);

    const packFirst = billing.provisionApiKey('cus_pack_first', {
      orderId: 'cs_pack_first',
      credits: 100,
      entitlementKind: 'credit_pack',
    });
    const subscriptionAfter = billing.provisionApiKey('cus_pack_first', {
      orderId: 'cs_subscription_after_pack',
      subscriptionId: 'sub_subscription_after_pack',
      orderCreatedAt: 200,
      entitlementKind: 'subscription',
      enforceCancellationHistory: true,
    });
    assert.equal(subscriptionAfter.key, packFirst.key);
    assert.equal(subscriptionAfter.remainingCredits, null);
  });

  test('cancellation tombstone blocks delayed checkout, and an old order never reveals a replaced key', () => {
    const billing = requireFreshBilling('');
    billing.disableCustomerKeys('cus_cancelled_before_provision', {
      subscriptionId: 'sub_cancelled_before_provision',
      eventCreatedAt: 200,
    });
    const blocked = billing.provisionApiKey('cus_cancelled_before_provision', {
      orderId: 'cs_delayed_checkout',
      subscriptionId: 'sub_cancelled_before_provision',
      orderCreatedAt: 100,
      entitlementKind: 'subscription',
      enforceCancellationHistory: true,
    });
    assert.equal(blocked.key, null);
    assert.equal(blocked.entitlementActive, false);

    const legacyStore = billing.loadKeyStore();
    legacyStore.keys.tg_legacy_disabled = {
      customerId: 'cus_legacy_disabled',
      active: false,
      createdAt: '2026-01-01T00:00:00.000Z',
      disabledAt: '2026-01-02T00:00:00.000Z',
      remainingCredits: null,
    };
    fs.writeFileSync(keyStorePath, JSON.stringify(legacyStore, null, 2));
    const legacyReplay = billing.provisionApiKey('cus_legacy_disabled', {
      orderId: 'cs_legacy_replay',
      orderCreatedAt: Math.floor(Date.parse('2026-01-01T12:00:00.000Z') / 1000),
      entitlementKind: 'subscription',
      enforceCancellationHistory: true,
    });
    assert.equal(legacyReplay.key, null);
    assert.equal(legacyReplay.entitlementActive, false);

    const original = billing.provisionApiKey('cus_rotation_recovery', {
      orderId: 'cs_rotation_recovery',
      entitlementKind: 'subscription',
    });
    const rotated = billing.rotateApiKey(original.key);
    const replayed = billing.provisionApiKey('cus_rotation_recovery', {
      orderId: 'cs_rotation_recovery',
      entitlementKind: 'subscription',
    });
    // Replacing a key cuts off everyone who had the old one, so the page after payment does not show the new one.
    assert.equal(replayed.key, null);
    assert.equal(billing.validateApiKey(rotated.key).valid, true);
  });
});

describe('billing.js — funnel ledger', () => {
  beforeEach(() => { 
    clearBillingArtifacts(); 
    delete require.cache[require.resolve('../scripts/billing')];
    process.env._TEST_FUNNEL_LEDGER_PATH = testFunnelLedgerPath;
    process.env._TEST_REVENUE_LEDGER_PATH = testRevenueLedgerPath;
    delete process.env.THUMBGATE_GITHUB_MARKETPLACE_PLAN_PRICES_JSON;
  });

  test('createCheckoutSession emits acquisition event', async () => {
    const billing = require('../scripts/billing');
    const result = await billing.createCheckoutSession({
      installId: 'inst_123',
      metadata: {
        source: 'website',
        utmSource: 'website',
        utmMedium: 'cta_button',
        utmCampaign: 'test',
      },
    });
    assert.ok(result.sessionId.startsWith('test_session_'));
    assert.match(result.traceId, /^checkout_/);
    const events = readLedgerEvents();
    const acq = events.find(e => e.stage === 'acquisition');
    assert.ok(acq);
    assert.equal(acq.installId, 'inst_123');
    assert.equal(acq.traceId, result.traceId);
    assert.equal(acq.metadata.utmSource, 'website');
    assert.equal(acq.metadata.utmCampaign, 'test');
  });

  test('checkout session payload omits null customer email', () => {
    const billing = require('../scripts/billing');
    const withoutEmail = billing._buildCheckoutSessionPayload({
      successUrl: 'https://example.com/success',
      cancelUrl: 'https://example.com/cancel',
      customerEmail: null,
      checkoutMetadata: {
        traceId: 'trace_checkout_payload',
      },
    });
    assert.equal(Object.prototype.hasOwnProperty.call(withoutEmail, 'customer_email'), false);

    const withEmail = billing._buildCheckoutSessionPayload({
      successUrl: 'https://example.com/success',
      cancelUrl: 'https://example.com/cancel',
      customerEmail: 'buyer@example.com',
      checkoutMetadata: {
        traceId: 'trace_checkout_payload_email',
      },
    });
    assert.equal(withEmail.customer_email, 'buyer@example.com');
    assert.equal(withoutEmail.mode, 'subscription');
    // Pro's 14-day trial starts with no card, like Team.
    assert.equal(withoutEmail.payment_method_collection, 'if_required');
    assert.equal(withoutEmail.allow_promotion_codes, true);
    assert.deepEqual(withoutEmail.after_expiration, {
      recovery: {
        enabled: true,
        allow_promotion_codes: true,
      },
    });
    assert.deepEqual(withoutEmail.subscription_data, { trial_period_days: 14, trial_settings: { end_behavior: { missing_payment_method: 'cancel' } } });
    assert.equal(withoutEmail.metadata.priceId, billing.CONFIG.STRIPE_PRICE_ID_PRO_MONTHLY);
    assert.equal(withoutEmail.line_items[0].price_data.unit_amount, 1900);
    assert.equal(withoutEmail.line_items[0].price_data.recurring.interval, 'month');
    assert.match(withoutEmail.line_items[0].price_data.product_data.images[0], /\/assets\/brand\/thumbgate-icon-pro-512\.png$/);
    assert.match(withoutEmail.branding_settings.logo.url, /\/assets\/brand\/thumbgate-logo-1200x360\.png$/);
    assert.equal(Object.prototype.hasOwnProperty.call(withoutEmail.branding_settings, 'icon'), false);
    assert.equal(withoutEmail.line_items[0].quantity, 1);
  });

  test('checkout session payload selects annual Pro and Team pricing explicitly', () => {
    const billing = require('../scripts/billing');

    const annual = billing._buildCheckoutSessionPayload({
      successUrl: 'https://example.com/success',
      cancelUrl: 'https://example.com/cancel',
      checkoutMetadata: {
        traceId: 'trace_checkout_payload_annual',
        planId: 'pro',
        billingCycle: 'annual',
      },
    });
    assert.equal(annual.metadata.priceId, billing.CONFIG.STRIPE_PRICE_ID_PRO_ANNUAL);
    assert.equal(annual.line_items[0].price_data.unit_amount, 14900);
    assert.equal(annual.line_items[0].price_data.recurring.interval, 'year');
    assert.equal(annual.line_items[0].quantity, 1);
    assert.equal(annual.payment_method_collection, 'if_required');
    assert.deepEqual(annual.subscription_data, { trial_period_days: 14, trial_settings: { end_behavior: { missing_payment_method: 'cancel' } } });
    assert.equal(annual.metadata.billingCycle, 'annual');

    const team = billing._buildCheckoutSessionPayload({
      successUrl: 'https://example.com/success',
      cancelUrl: 'https://example.com/cancel',
      checkoutMetadata: {
        traceId: 'trace_checkout_payload_team',
        planId: 'team',
        billingCycle: 'monthly',
        seatCount: 2,
      },
    });
    assert.equal(team.metadata.priceId, billing.CONFIG.STRIPE_PRICE_ID_TEAM_MONTHLY);
    assert.equal(team.line_items[0].price_data.unit_amount, 2400);
    assert.equal(team.line_items[0].price_data.recurring.interval, 'month');
    assert.equal(team.line_items[0].quantity, 2);
    assert.equal(team.payment_method_collection, 'if_required');
    assert.equal(team.subscription_data.trial_period_days, 14);
    assert.deepEqual(team.subscription_data.trial_settings, { end_behavior: { missing_payment_method: 'cancel' } });
    assert.equal(team.metadata.planId, 'team');
    assert.equal(team.metadata.seatCount, '2');

    // Regression guard: each tier must ship its own product image so the
    // Stripe product catalog, checkout, and dashboard never render twins.
    const proIcon = annual.line_items[0].price_data.product_data.images[0];
    const teamIcon = team.line_items[0].price_data.product_data.images[0];
    assert.match(proIcon, /\/assets\/brand\/thumbgate-icon-pro-512\.png$/);
    assert.match(teamIcon, /\/assets\/brand\/thumbgate-icon-team-512\.png$/);
    assert.notEqual(proIcon, teamIcon);
  });

  test('checkout session payload only starts a trial when explicitly requested', () => {
    const billing = require('../scripts/billing');
    const trial = billing._buildCheckoutSessionPayload({
      successUrl: 'https://example.com/success',
      cancelUrl: 'https://example.com/cancel',
      checkoutMetadata: {
        traceId: 'trace_checkout_payload_trial',
        trial: 'true',
      },
    });

    assert.equal(trial.payment_method_collection, 'if_required');
    assert.deepEqual(trial.subscription_data, { trial_period_days: 14, trial_settings: { end_behavior: { missing_payment_method: 'cancel' } } });

    const customTrial = billing._buildCheckoutSessionPayload({
      successUrl: 'https://example.com/success',
      cancelUrl: 'https://example.com/cancel',
      checkoutMetadata: {
        traceId: 'trace_checkout_payload_custom_trial',
        trial_period_days: '14',
      },
    });

    assert.deepEqual(customTrial.subscription_data, { trial_period_days: 14, trial_settings: { end_behavior: { missing_payment_method: 'cancel' } } });
  });

  test('Pro trial length cannot be changed by metadata, and the email states the cardless 14-day trial', () => {
    const billing = require('../scripts/billing');
    const longer = billing._buildCheckoutSessionPayload({
      successUrl: 'https://example.com/success',
      cancelUrl: 'https://example.com/cancel',
      checkoutMetadata: { traceId: 't_len', trial_days: '30' },
    });
    assert.equal(longer.subscription_data.trial_period_days, 14);
    const email = billing._buildTrialActivationEmail({ customerEmail: 'buyer@example.com', apiKey: 'k', planId: 'pro', trialing: true });
    assert.match(email.text, /No card on file during your trial/);
    assert.match(email.text, /add a card by day 14/);
    assert.match(email.html, /<p[^>]*>No card on file during your trial\. To keep Pro, add a card by day 14/);
    // Portal link must point at the working billing portal, not a dashboard link that does not exist.
    assert.match(email.text, /billing portal: https?:\/\/[^\s]+\/portal/);
    assert.match(email.html, /<a href="https?:\/\/[^"]+\/portal"[^>]*>billing portal<\/a>/);
    assert.equal(longer.metadata.proCardTrial, 'true');
    const payNow = billing._buildTrialActivationEmail({ customerEmail: 'buyer@example.com', apiKey: 'k', planId: 'pro', trialing: false });
    assert.doesNotMatch(payNow.text, /No card on file during your trial/);
    assert.doesNotMatch(payNow.html, /No card on file during your trial/);
  });

  test('Pro starts a 14-day card trial unless trial=0 or THUMBGATE_PRO_TRIAL=0 opts out', () => {
    const billing = require('../scripts/billing');
    const base = { successUrl: 'https://example.com/success', cancelUrl: 'https://example.com/cancel' };
    const optOut = billing._buildCheckoutSessionPayload({ ...base, checkoutMetadata: { traceId: 't_optout', trial: '0' } });
    assert.equal(Object.prototype.hasOwnProperty.call(optOut, 'subscription_data'), false);
    assert.match(optOut.custom_text.submit.message, /refund/i);
    const on = billing._buildCheckoutSessionPayload({ ...base, checkoutMetadata: { traceId: 't_on' } });
    assert.match(on.custom_text.submit.message, /14-day free trial, then \$19 per month/);
    const prev = process.env.THUMBGATE_PRO_TRIAL;
    process.env.THUMBGATE_PRO_TRIAL = '0';
    try {
      const off = billing._buildCheckoutSessionPayload({ ...base, checkoutMetadata: { traceId: 't_env' } });
      assert.equal(Object.prototype.hasOwnProperty.call(off, 'subscription_data'), false);
      const stillOff = billing._buildCheckoutSessionPayload({ ...base, checkoutMetadata: { traceId: 't_env2', trial: 'true', trial_period_days: '7' } });
      assert.equal(Object.prototype.hasOwnProperty.call(stillOff, 'subscription_data'), false);
      const payNow = billing._buildTrialActivationEmail({ customerEmail: 'buyer@example.com', apiKey: 'k', planId: 'pro', trialing: false });
      assert.equal(payNow.subject, 'Your ThumbGate Pro plan is live');
    } finally {
      if (prev === undefined) delete process.env.THUMBGATE_PRO_TRIAL; else process.env.THUMBGATE_PRO_TRIAL = prev;
    }
  });

  test('checkout session status preserves trace id for cross-service lookup', async () => {
    const billing = require('../scripts/billing');
    const checkout = await billing.createCheckoutSession({
      installId: 'inst_trace_lookup',
      customerEmail: 'buyer@example.com',
    });
    const session = await billing.getCheckoutSessionStatus(checkout.sessionId);
    assert.equal(session.found, true);
    assert.equal(session.traceId, checkout.traceId);
    assert.equal(session.customerEmail, 'buyer@example.com');
    assert.equal(session.trialEmail.status, 'skipped');
    assert.equal(session.trialEmail.reason, 'missing_resend_api_key');
  });

  test('trial activation email includes the license command and records provider delivery', async () => {
    process.env.THUMBGATE_RESEND_API_KEY = 're_test_provider_key';
    const billing = requireFreshBilling('');
    const delivered = [];
    const result = await billing._sendTrialActivationEmail({
      sessionId: 'cs_test_email_001',
      customerEmail: 'Buyer@Example.com',
      apiKey: 'tg_test_activation_key',
      planId: 'pro',
      appOrigin: 'https://thumbgate-production.up.railway.app',
      source: 'unit_test',
    }, {
      transport: async (message) => {
        delivered.push(message);
        return { ok: true, body: { id: 'email_test_001' } };
      },
    });

    assert.equal(result.status, 'sent');
    assert.equal(result.customerEmail, 'buyer@example.com');
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].subject, 'Your 14-day ThumbGate Pro trial is live');
    assert.match(delivered[0].text, /thumbgate pro --activate --key=tg_test_activation_key/);
    assert.match(delivered[0].text, /Pre-Action Checks/);
    assert.match(delivered[0].text, /Give one concrete thumbs up or thumbs down/);
    assert.match(delivered[0].html, /Reliability Gateway blocks/);
    assert.match(delivered[0].html, /verification evidence/);
    assert.deepEqual(delivered[0].to, ['buyer@example.com']);

    const rows = fs.readFileSync(testTrialEmailLedgerPath, 'utf-8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(rows[0].status, 'sent');
    assert.equal(rows[0].providerId, 'email_test_001');
    assert.equal(Object.prototype.hasOwnProperty.call(rows[0], 'apiKey'), false);
  });

  test('trial activation email skips incomplete delivery inputs without ledger churn', async () => {
    const billing = requireFreshBilling('');

    const missingEmail = await billing._sendTrialActivationEmail({
      sessionId: 'cs_missing_email',
      customerEmail: '',
      apiKey: 'tg_test_activation_key',
    });
    const missingKey = await billing._sendTrialActivationEmail({
      sessionId: 'cs_missing_key',
      customerEmail: 'buyer@example.com',
      apiKey: '',
    });

    assert.deepEqual(missingEmail, { status: 'skipped', reason: 'missing_customer_email' });
    assert.deepEqual(missingKey, {
      status: 'skipped',
      reason: 'missing_api_key',
      customerEmail: 'buyer@example.com',
    });
    assert.deepEqual(readTrialEmailRows(), []);
  });

  test('trial activation email dedupes sent messages and records provider errors safely', async () => {
    process.env.THUMBGATE_RESEND_API_KEY = 're_test_provider_key';
    const billing = requireFreshBilling('');
    const delivered = [];

    const first = await billing._sendTrialActivationEmail({
      sessionId: 'cs_test_email_dedupe',
      customerEmail: 'buyer@example.com',
      apiKey: 'tg_test_activation_key',
      planId: 'pro',
      source: 'unit_test',
    }, {
      transport: async (message) => {
        delivered.push(message);
        return { ok: true, body: { id: 'email_dedupe_001' } };
      },
    });
    const second = await billing._sendTrialActivationEmail({
      sessionId: 'cs_test_email_dedupe',
      customerEmail: 'buyer@example.com',
      apiKey: 'tg_test_activation_key',
      planId: 'pro',
      source: 'unit_test',
    }, {
      transport: async () => {
        throw new Error('duplicate send attempted');
      },
    });
    const otherPurchase = await billing._sendTrialActivationEmail({
      sessionId: 'cs_test_email_second_purchase',
      customerEmail: 'buyer@example.com',
      apiKey: 'tg_test_second_key',
      planId: 'pro',
      source: 'unit_test',
    }, { transport: async () => ({ ok: true, body: { id: 'email_second_001' } }) });
    assert.equal(otherPurchase.status, 'sent', 'each purchase mails its own key');
    const failed = await billing._sendTrialActivationEmail({
      sessionId: 'cs_test_email_failed',
      customerEmail: 'fail@example.com',
      apiKey: 'tg_failed_activation_key',
      planId: 'pro',
      source: 'unit_test',
    }, {
      transport: async () => {
        throw new Error('provider rejected message');
      },
    });

    assert.equal(first.status, 'sent');
    assert.equal(second.status, 'already_sent');
    assert.equal(second.providerId, 'email_dedupe_001');
    assert.equal(failed.status, 'failed');
    assert.equal(failed.reason, 'provider_error');
    assert.equal(delivered.length, 1);

    const rows = readTrialEmailRows();
    assert.deepEqual(rows.map((row) => row.status), ['sent', 'sent', 'failed']);
    assert.equal(rows[2].error, 'provider rejected message');
    assert.equal(Object.prototype.hasOwnProperty.call(rows[2], 'apiKey'), false);
  });

  test('trial activation email records missing provider once per checkout session', async () => {
    const billing = requireFreshBilling('');

    const first = await billing._sendTrialActivationEmail({
      sessionId: 'cs_test_email_no_provider',
      customerEmail: 'buyer@example.com',
      apiKey: 'tg_test_activation_key',
      planId: 'pro',
    });
    const second = await billing._sendTrialActivationEmail({
      sessionId: 'cs_test_email_no_provider',
      customerEmail: 'buyer@example.com',
      apiKey: 'tg_test_activation_key',
      planId: 'pro',
    });

    assert.equal(first.status, 'skipped');
    assert.equal(first.reason, 'missing_resend_api_key');
    assert.equal(second.status, 'skipped');
    assert.equal(second.reason, 'missing_resend_api_key');

    const rows = readTrialEmailRows();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'skipped');
    assert.equal(rows[0].reason, 'missing_resend_api_key');
  });

  test('trial activation email uses Resend transport and reports API errors', async () => {
    process.env.THUMBGATE_RESEND_API_KEY = 're_test_provider_key';
    const acceptedBodies = [];
    let restoreHttps = installHttpsRequestMock(({ body, callback }) => {
      acceptedBodies.push(JSON.parse(body));
      emitHttpsResponse(callback, 202, { id: 'resend_email_001' });
    });
    let billing = requireFreshBilling('');
    billing._mailer = null;
    try {
      const sent = await billing._sendTrialActivationEmail({
        sessionId: 'cs_test_resend_success',
        customerEmail: 'buyer@example.com',
        apiKey: 'tg_resend_success',
        planId: 'pro',
      });

      assert.equal(sent.status, 'sent');
      assert.equal(sent.providerId, 'resend_email_001');
      assert.equal(acceptedBodies.length, 1);
      assert.deepEqual(acceptedBodies[0].to, ['buyer@example.com']);
      assert.equal(acceptedBodies[0].subject, 'Your 14-day ThumbGate Pro trial is live');
      assert.match(acceptedBodies[0].text, /thumbgate pro --activate --key=tg_resend_success/);
      assert.match(acceptedBodies[0].html, /Pre-Action Checks/);
    } finally {
      restoreHttps();
    }

    restoreHttps = installHttpsRequestMock(({ callback }) => {
      emitHttpsResponse(callback, 403, { message: 'domain is not verified' });
    });
    billing = requireFreshBilling('');
    billing._mailer = null;
    try {
      const failed = await billing._sendTrialActivationEmail({
        sessionId: 'cs_test_resend_failure',
        customerEmail: 'fail@example.com',
        apiKey: 'tg_resend_failure',
        planId: 'pro',
      });

      assert.equal(failed.status, 'failed');
      assert.equal(failed.reason, 'provider_error');
      assert.equal(failed.error, 'domain is not verified');
    } finally {
      restoreHttps();
    }
  });

  test('checkout session payload supports hosted credit packs with public product image', () => {
    const billing = require('../scripts/billing');
    billing.CONFIG.CREDIT_PACKS.test_pack = {
      id: 'test_pack',
      name: 'ThumbGate Credit Pack',
      currency: 'USD',
      amountCents: 5000,
      credits: 1000,
    };

    const payload = billing._buildCheckoutSessionPayload({
      successUrl: 'https://example.com/success',
      cancelUrl: 'https://example.com/cancel',
      customerEmail: 'buyer@example.com',
      checkoutMetadata: {
        traceId: 'trace_credit_pack',
        planId: 'credits',
      },
      packId: 'test_pack',
      appOrigin: 'https://thumbgate-production.up.railway.app',
    });

    assert.equal(payload.mode, 'payment');
    assert.equal(payload.customer_creation, 'always');
    assert.equal(payload.customer_email, 'buyer@example.com');
    assert.equal(payload.metadata.packId, 'test_pack');
    assert.equal(payload.metadata.credits, '1000');
    assert.equal(payload.line_items[0].price_data.currency, 'usd');
    assert.equal(payload.line_items[0].price_data.unit_amount, 5000);
    assert.equal(payload.line_items[0].price_data.product_data.name, 'ThumbGate Credit Pack');
    assert.deepEqual(payload.line_items[0].price_data.product_data.images, [
      'https://thumbgate-production.up.railway.app/assets/brand/thumbgate-icon-512.png',
    ]);
    assert.equal(Object.prototype.hasOwnProperty.call(payload, 'subscription_data'), false);

    delete billing.CONFIG.CREDIT_PACKS.test_pack;
  });

  test('hosted checkout retries without unsupported branding settings', async () => {
    const attempts = [];
    const restoreStripe = installStripeMock(function Stripe() {
      return {
        prices: activePrices(),
        checkout: {
          sessions: {
            create: async (payload) => {
              attempts.push(payload);
              if (attempts.length === 1) {
                throw new Error('Received unknown parameter: branding_settings');
              }
              return { id: 'cs_live_fallback', url: 'https://checkout.stripe.com/c/pay/cs_live_fallback' };
            },
          },
        },
      };
    });

    try {
      const billing = requireFreshBilling('sk_test_live_checkout');
      const result = await billing.createCheckoutSession({
        installId: 'inst_live_checkout',
        customerEmail: 'buyer@example.com',
        appOrigin: 'https://thumbgate-production.up.railway.app',
        humanClick: { admitted: true, metadata: {} },
      });

      assert.equal(result.localMode, false);
      assert.equal(result.sessionId, 'cs_live_fallback');
      assert.equal(attempts.length, 2);
      assert.ok(attempts[0].branding_settings);
      assert.equal(Object.prototype.hasOwnProperty.call(attempts[1], 'branding_settings'), false);
      // The configured active price is charged by id (its product carries the image in Stripe),
      // so no inline price_data and no new ad hoc price per session.
      assert.equal(attempts[1].line_items[0].price, billing.CONFIG.STRIPE_PRICE_ID_PRO_MONTHLY);
      assert.equal(attempts[1].line_items[0].price_data, undefined);
    } finally {
      restoreStripe();
    }
  });

  test('hosted checkout status provisions key and exposes trial email delivery status', async () => {
    const restoreStripe = installStripeMock(function Stripe() {
      return {
        checkout: {
          sessions: {
            retrieve: async (sessionId) => ({
              id: sessionId,
              customer: 'cus_live_status',
              customer_details: { email: 'Buyer@Example.com' },
              customer_email: null,
              payment_status: 'paid',
              status: 'complete',
              mode: 'subscription',
              metadata: {
                installId: 'inst_live_status',
                traceId: 'trace_live_status',
                planId: 'pro',
                credits: '25',
                ctaId: 'install-free',
                ctaPlacement: 'pricing',
                landingPath: '/',
                referrerHost: 'thumbgate.test',
              },
            }),
          },
        },
      };
    });

    try {
      const billing = requireFreshBilling('sk_test_live_status');
      const status = await billing.getCheckoutSessionStatus('cs_live_status');

      assert.equal(status.found, true);
      assert.equal(status.localMode, false);
      assert.equal(status.paid, true);
      assert.equal(status.customerEmail, 'Buyer@Example.com');
      assert.equal(status.installId, 'inst_live_status');
      assert.equal(status.traceId, 'trace_live_status');
      assert.equal(status.remainingCredits, null, 'subscription entitlements are unlimited; client metadata cannot constrain or inflate them');
      assert.equal(status.trialEmail.status, 'skipped');
      assert.equal(status.trialEmail.reason, 'missing_resend_api_key');
    } finally {
      restoreStripe();
    }
  });

  test('status lookup expands the subscription yet stores only its id and reports Stripe trial_end', async () => {
    let retrieveArgs = null;
    const restoreStripe = installStripeMock(function Stripe() {
      return {
        checkout: {
          sessions: {
            retrieve: async (sessionId, opts) => {
              retrieveArgs = opts;
              return {
                id: sessionId,
                customer: 'cus_expanded_sub',
                customer_details: { email: 'buyer@example.com' },
                payment_status: 'paid',
                status: 'complete',
                mode: 'subscription',
                subscription: { id: 'sub_expanded_1', trial_end: 1893456000 },
                metadata: { planId: 'pro', proCardTrial: 'true', traceId: 'trace_expanded_sub' },
              };
            },
          },
        },
      };
    });
    try {
      setupTempStore();
      const billing = requireFreshBilling('sk_test_expanded_sub');
      const status = await billing.getCheckoutSessionStatus('cs_expanded_sub');
      assert.deepEqual(retrieveArgs, { expand: ['subscription'] });
      assert.equal(status.paid, true);
      const stored = fs.readFileSync(testApiKeysPath, 'utf8');
      assert.match(stored, /sub_expanded_1/);
      assert.doesNotMatch(stored, /\[object Object\]/);
    } finally {
      restoreStripe();
    }
  });

  test('hosted diagnostic status never provisions a Pro key', async () => {
    const restoreStripe = installStripeMock(function Stripe() {
      return {
        checkout: {
          sessions: {
            retrieve: async (sessionId) => ({
              id: sessionId,
              customer: 'cus_diagnostic_status',
              customer_details: { email: 'diagnostic@example.com' },
              payment_status: 'paid',
              status: 'complete',
              mode: 'payment',
              amount_subtotal: 49900,
              amount_total: 49900,
              currency: 'usd',
              payment_link: TEST_DIAGNOSTIC_PAYMENT_LINK_ID,
              metadata: { planId: 'sprint_diagnostic', traceId: 'trace_diagnostic_status' },
            }),
          },
        },
      };
    });

    try {
      setupTempStore();
      const billing = requireFreshBilling('sk_test_diagnostic_status');
      const status = await billing.getCheckoutSessionStatus('cs_diagnostic_status');

      assert.equal(status.found, true);
      assert.equal(status.paid, true);
      assert.equal(status.offerKind, 'workflow_hardening_diagnostic');
      assert.equal(status.apiKey, null);
      assert.equal(status.remainingCredits, null);
      assert.equal(status.trialEmail.reason, 'diagnostic_order');
      assert.equal(fs.existsSync(testApiKeysPath), false);
    } finally {
      restoreStripe();
    }
  });

  test('hosted one-time no-payment session never provisions a Pro key', async () => {
    const restoreStripe = installStripeMock(function Stripe() {
      return {
        checkout: {
          sessions: {
            retrieve: async (sessionId) => ({
              id: sessionId,
              customer: 'cus_no_payment_status',
              customer_details: { email: 'free@example.com' },
              payment_status: 'no_payment_required',
              status: 'complete',
              mode: 'payment',
              amount_total: 0,
              currency: 'usd',
              metadata: { planId: 'pro' },
            }),
          },
        },
      };
    });

    try {
      setupTempStore();
      const billing = requireFreshBilling('sk_test_no_payment_status');
      const status = await billing.getCheckoutSessionStatus('cs_no_payment_status');
      assert.equal(status.found, true);
      assert.equal(status.paid, false);
      assert.equal(fs.existsSync(testApiKeysPath), false);
    } finally {
      restoreStripe();
    }
  });

  test('hosted paid service order never provisions a Pro key', async () => {
    const restoreStripe = installStripeMock(function Stripe() {
      return {
        checkout: {
          sessions: {
            retrieve: async (sessionId) => ({
              id: sessionId,
              customer: 'cus_first_failure_rule',
              customer_details: { email: 'service@example.com' },
              payment_status: 'paid',
              status: 'complete',
              mode: 'payment',
              amount_total: 100,
              currency: 'usd',
              payment_link: 'plink_first_failure_rule',
              metadata: {
                thumbgate_tier: 'first_failure_rule',
                thumbgate_lookup_key: 'thumbgate_first_failure_rule',
              },
            }),
          },
        },
      };
    });

    try {
      setupTempStore();
      const billing = requireFreshBilling('sk_test_service_order_status');
      const status = await billing.getCheckoutSessionStatus('cs_first_failure_rule');
      assert.equal(status.found, true);
      assert.equal(status.paid, true);
      assert.equal(status.apiKey, null);
      assert.equal(status.trialEmail.reason, 'non_entitlement_order');
      assert.equal(fs.existsSync(testApiKeysPath), false);
    } finally {
      restoreStripe();
    }
  });

  test('hosted guest credit-pack status provisions against a stable guest customer', async () => {
    const restoreStripe = installStripeMock(function Stripe() {
      return {
        checkout: {
          sessions: {
            retrieve: async (sessionId) => ({
              id: sessionId,
              customer: null,
              customer_details: { email: 'guest-pack@example.com' },
              payment_status: 'paid',
              status: 'complete',
              mode: 'payment',
              created: 100,
              amount_total: 5000,
              currency: 'usd',
              metadata: { packId: 'guest_pack_100', credits: '100' },
            }),
          },
        },
      };
    });

    try {
      setupTempStore();
      const billing = requireFreshBilling('sk_test_guest_pack_status');
      billing.CONFIG.CREDIT_PACKS.guest_pack_100 = {
        id: 'guest_pack_100',
        name: '100 credits',
        credits: 100,
        amountCents: 5000,
        currency: 'USD',
      };
      const status = await billing.getCheckoutSessionStatus('cs_guest_pack_status');
      assert.equal(status.found, true);
      assert.equal(status.paid, true);
      assert.match(status.customerId, /^guest_[a-f0-9]{24}$/);
      assert.match(status.apiKey, /^tg_/);
      assert.equal(status.remainingCredits, 100);
      delete billing.CONFIG.CREDIT_PACKS.guest_pack_100;
    } finally {
      restoreStripe();
    }
  });

  test('polling a canceled checkout session cannot resurrect its entitlement', async () => {
    const restoreStripe = installStripeMock(function Stripe() {
      return {
        checkout: {
          sessions: {
            retrieve: async (sessionId) => ({
              id: sessionId,
              customer: 'cus_cancelled_checkout',
              customer_details: { email: 'cancelled@example.com' },
              payment_status: 'paid',
              status: 'complete',
              mode: 'subscription',
              amount_total: 1900,
              currency: 'usd',
              metadata: { planId: 'pro' },
            }),
          },
        },
      };
    });

    try {
      setupTempStore();
      const billing = requireFreshBilling('sk_test_cancelled_poll');
      const first = await billing.getCheckoutSessionStatus('cs_cancelled_checkout');
      assert.ok(first.apiKey);
      billing.disableCustomerKeys('cus_cancelled_checkout');

      const second = await billing.getCheckoutSessionStatus('cs_cancelled_checkout');
      assert.equal(second.apiKey, null);
      assert.equal(second.trialEmail.reason, 'entitlement_inactive');
      const keys = billing.loadKeyStore().keys;
      assert.equal(Object.keys(keys).length, 1, 'polling must not mint a replacement key');
      assert.equal(Object.values(keys)[0].active, false);
    } finally {
      restoreStripe();
    }
  });

  test('stripe webhook provisions and reports skipped activation email when provider is missing', async () => {
    const savedWebhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
    const savedAllowUnsigned = process.env.THUMBGATE_ALLOW_UNSIGNED_STRIPE_WEBHOOKS;
    process.env.STRIPE_WEBHOOK_SECRET = '';
    process.env.THUMBGATE_ALLOW_UNSIGNED_STRIPE_WEBHOOKS = '1';
    const billing = requireFreshBilling('sk_test_webhook');
    try {
      const result = await billing.handleWebhook(Buffer.from(JSON.stringify({
        type: 'checkout.session.completed',
        data: {
          object: {
            id: 'cs_test_webhook_email',
            customer: 'cus_webhook_email',
            customer_email: null,
            customer_details: { email: 'webhook@example.com' },
            payment_status: 'paid',
            mode: 'subscription',
            amount_total: 1900,
            currency: 'usd',
            metadata: {
              installId: 'inst_webhook_email',
              traceId: 'trace_webhook_email',
              planId: 'pro',
              billingCycle: 'monthly',
              visitAutomated: 'no',
              visitHeadless: 'no',
              visitAgent: 'none',
              visitFromSite: 'yes',
              visitSecondsToClick: '10_to_60',
            },
          },
        },
      })), null);

      const ledgers = [process.env._TEST_FUNNEL_LEDGER_PATH, process.env._TEST_REVENUE_LEDGER_PATH].map((file) => fs.readFileSync(file, 'utf8'));
      for (const text of ledgers) {
        assert.match(text, /webhook_email/);
        assert.doesNotMatch(text, /visitAutomated|visitHeadless|visitAgent|visitFromSite|visitSecondsToClick/, 'the visit facts stay in Stripe');
      }
      assert.equal(result.handled, true);
      assert.equal(result.action, 'provisioned_api_key');
      assert.ok(result.result.key.startsWith('tg_'));
      assert.equal(result.trialEmail.status, 'skipped');
      assert.equal(result.trialEmail.reason, 'missing_resend_api_key');

      const rows = readTrialEmailRows();
      assert.equal(rows.length, 1);
      assert.equal(rows[0].sessionId, 'cs_test_webhook_email');
      assert.equal(rows[0].customerEmail, 'webhook@example.com');
      assert.equal(rows[0].source, 'stripe_webhook_checkout_completed');
      assert.equal(Object.prototype.hasOwnProperty.call(rows[0], 'apiKey'), false);
    } finally {
      if (savedWebhookSecret === undefined) delete process.env.STRIPE_WEBHOOK_SECRET;
      else process.env.STRIPE_WEBHOOK_SECRET = savedWebhookSecret;
      if (savedAllowUnsigned === undefined) delete process.env.THUMBGATE_ALLOW_UNSIGNED_STRIPE_WEBHOOKS;
      else process.env.THUMBGATE_ALLOW_UNSIGNED_STRIPE_WEBHOOKS = savedAllowUnsigned;
    }
  });

  test('external Payment Link webhook restores marketplace attribution from client_reference_id', async () => {
    const savedWebhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
    const savedAllowUnsigned = process.env.THUMBGATE_ALLOW_UNSIGNED_STRIPE_WEBHOOKS;
    process.env.STRIPE_WEBHOOK_SECRET = '';
    process.env.THUMBGATE_ALLOW_UNSIGNED_STRIPE_WEBHOOKS = '1';
    const { packCheckoutReference } = require('../scripts/checkout-attribution-reference');
    const billing = requireFreshBilling('sk_test_payment_link_attribution');
    billing._mailer = {
      sendEmail: async () => ({ sent: true, id: 'email_payment_link_attribution' }),
    };
    try {
      const result = await billing.handleWebhook(Buffer.from(JSON.stringify({
        type: 'checkout.session.completed',
        data: {
          object: {
            id: 'cs_test_aiventyx_diagnostic',
            customer: 'cus_aiventyx_diagnostic',
            customer_details: { email: 'buyer@example.com' },
            payment_status: 'paid',
            mode: 'payment',
            amount_total: 49900,
            currency: 'usd',
            payment_link: TEST_DIAGNOSTIC_PAYMENT_LINK_ID,
            metadata: {},
            client_reference_id: packCheckoutReference({
              utmSource: 'aiventyx',
              acquisitionId: 'acq_aiventyx_diagnostic',
              planId: 'sprint_diagnostic',
            }),
          },
        },
      })), null);

      assert.equal(result.handled, true);
      const paidEvent = readLedgerEvents().find((entry) => (
        entry.event === 'stripe_checkout_completed'
        && entry.evidence === 'cs_test_aiventyx_diagnostic'
      ));
      assert.equal(paidEvent.metadata.source, 'aiventyx');
      assert.equal(paidEvent.metadata.acquisitionId, 'acq_aiventyx_diagnostic');

      const revenueEvent = readRevenueEvents().find((entry) => (
        entry.event === 'stripe_checkout_completed'
        && entry.orderId === 'cs_test_aiventyx_diagnostic'
      ));
      assert.equal(revenueEvent.attribution.source, 'aiventyx');
      assert.equal(revenueEvent.acquisitionId, 'acq_aiventyx_diagnostic');
    } finally {
      if (savedWebhookSecret === undefined) delete process.env.STRIPE_WEBHOOK_SECRET;
      else process.env.STRIPE_WEBHOOK_SECRET = savedWebhookSecret;
      if (savedAllowUnsigned === undefined) delete process.env.THUMBGATE_ALLOW_UNSIGNED_STRIPE_WEBHOOKS;
      else process.env.THUMBGATE_ALLOW_UNSIGNED_STRIPE_WEBHOOKS = savedAllowUnsigned;
      billing._mailer = null;
    }
  });

  test('stripe webhook fails closed when live billing lacks a webhook secret', async () => {
    const savedWebhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
    const savedAllowUnsigned = process.env.THUMBGATE_ALLOW_UNSIGNED_STRIPE_WEBHOOKS;
    process.env.STRIPE_WEBHOOK_SECRET = '';
    delete process.env.THUMBGATE_ALLOW_UNSIGNED_STRIPE_WEBHOOKS;
    const billing = requireFreshBilling('sk_test_missing_webhook_secret');
    try {
      assert.equal(billing.verifyWebhookSignature(Buffer.from('{"id":"evt_forged"}'), ''), false);
      const result = await billing.handleWebhook(Buffer.from(JSON.stringify({
        type: 'checkout.session.completed',
        data: { object: { id: 'cs_forged', customer_details: { email: 'forged@example.com' } } },
      })), '');
      assert.equal(result.handled, false);
      assert.equal(result.reason, 'invalid_signature');
      assert.match(result.error, /STRIPE_WEBHOOK_SECRET is required/i);
    } finally {
      if (savedWebhookSecret === undefined) delete process.env.STRIPE_WEBHOOK_SECRET;
      else process.env.STRIPE_WEBHOOK_SECRET = savedWebhookSecret;
      if (savedAllowUnsigned === undefined) delete process.env.THUMBGATE_ALLOW_UNSIGNED_STRIPE_WEBHOOKS;
      else process.env.THUMBGATE_ALLOW_UNSIGNED_STRIPE_WEBHOOKS = savedAllowUnsigned;
    }
  });

  test('recordUsage emits activation only once', () => {
    const billing = require('../scripts/billing');
    const p = billing.provisionApiKey('cus_act');
    billing.recordUsage(p.key);
    billing.recordUsage(p.key);
    const events = readLedgerEvents();
    assert.equal(events.filter(e => e.stage === 'activation').length, 1);
  });

  test('getBillingSummary merges funnel ledger and key store state', () => {
    const billing = require('../scripts/billing');
    const {
      advanceWorkflowSprintLead,
      appendWorkflowSprintLead,
    } = require('../scripts/workflow-sprint-intake');
    const activeKey = billing.provisionApiKey('cus_summary_a', {
      installId: 'inst_summary_a',
      source: 'stripe_webhook_checkout_completed',
    });
    const disabledKey = billing.provisionApiKey('cus_summary_b', {
      installId: 'inst_summary_b',
      source: 'github_marketplace_purchased',
    });

    billing.recordUsage(activeKey.key);
    billing.recordUsage(activeKey.key);
    billing.disableCustomerKeys('cus_summary_b');
    billing.appendFunnelEvent({
      stage: 'acquisition',
      event: 'checkout_session_created',
      installId: 'inst_summary_a',
      evidence: 'sess_summary_a',
      metadata: {
        customerId: 'cus_summary_a',
        source: 'reddit',
        utmSource: 'reddit',
        utmMedium: 'organic_social',
        utmCampaign: 'reddit_launch',
        creator: 'reach_vb',
        community: 'ClaudeCode',
        postId: '1rsudq0',
        commentId: 'oa9mqjf',
        campaignVariant: 'comment_problem_solution',
        offerCode: 'REDDIT-EARLY',
      },
    });
    billing.appendFunnelEvent({
      stage: 'paid',
      event: 'stripe_checkout_completed',
      installId: 'inst_summary_a',
      evidence: 'cs_summary_a',
      traceId: 'trace_summary_a',
      metadata: {
        customerId: 'cus_summary_a',
        source: 'reddit',
        utmSource: 'reddit',
        utmMedium: 'organic_social',
        utmCampaign: 'reddit_launch',
        creator: 'reach_vb',
        community: 'ClaudeCode',
        postId: '1rsudq0',
        commentId: 'oa9mqjf',
        campaignVariant: 'comment_problem_solution',
        offerCode: 'REDDIT-EARLY',
      },
    });
    billing.appendRevenueEvent({
      provider: 'stripe',
      event: 'stripe_checkout_completed',
      status: 'paid',
      customerId: 'cus_summary_a',
      orderId: 'cs_summary_a',
      installId: 'inst_summary_a',
      traceId: 'trace_summary_a',
      amountCents: 4900,
      currency: 'usd',
      amountKnown: true,
      recurringInterval: null,
      attribution: {
        source: 'reddit',
        utmSource: 'reddit',
        utmMedium: 'organic_social',
        utmCampaign: 'reddit_launch',
        creator: 'reach_vb',
        community: 'ClaudeCode',
        postId: '1rsudq0',
        commentId: 'oa9mqjf',
        campaignVariant: 'comment_problem_solution',
        offerCode: 'REDDIT-EARLY',
      },
      metadata: { subscriptionId: 'sub_summary_a' },
    });
    const workflowSprintLead = appendWorkflowSprintLead({
      email: 'ops@example.com',
      company: 'Example Co',
      workflow: 'Claude code modernization approvals',
      owner: 'Platform lead',
      blocker: 'Auditors reject deployments without machine-readable proof',
      runtime: 'Claude Code + MCP',
      source: 'linkedin',
      utmSource: 'linkedin',
      utmCampaign: 'workflow_hardening',
      creator: 'reach_vb',
      community: 'platform',
    });

    const summary = billing.getBillingSummary();
    assert.equal(summary.coverage.source, 'funnel_ledger+revenue_ledger+key_store+workflow_sprint_leads');
    assert.equal(summary.coverage.tracksBookedRevenue, true);
    assert.equal(summary.coverage.tracksPaidOrders, true);
    assert.equal(summary.coverage.tracksWorkflowSprintLeads, true);
    assert.equal(summary.coverage.tracksNewsletterSubscribers, true);
    assert.equal(summary.funnel.stageCounts.acquisition, 1);
    assert.equal(summary.funnel.stageCounts.activation, 1);
    assert.equal(summary.funnel.stageCounts.paid, 1);
    assert.equal(summary.signups.uniqueLeads, 1);
    assert.equal(summary.revenue.paidOrders, 1);
    assert.equal(summary.revenue.bookedRevenueCents, 4900);
    assert.equal(summary.revenue.amountKnownCoverageRate, 1);
    assert.equal(summary.revenue.paidProviderEvents, 1);
    assert.equal(summary.pipeline.workflowSprintLeads.total, 1);
    assert.equal(summary.pipeline.workflowSprintLeads.contactable, 1);
    assert.equal(summary.pipeline.workflowSprintLeads.byStatus.new, 1);
    assert.equal(summary.pipeline.workflowSprintLeads.bySource.linkedin, 1);
    assert.equal(summary.pipeline.workflowSprintLeads.byCampaign.workflow_hardening, 1);
    assert.equal(summary.pipeline.workflowSprintLeads.byCreator.reach_vb, 1);
    assert.equal(summary.pipeline.workflowSprintLeads.byCommunity.platform, 1);
    assert.equal(summary.pipeline.workflowSprintLeads.byRuntime['Claude Code + MCP'], 1);
    assert.equal(summary.pipeline.workflowSprintLeads.latestLead.email, 'ops@example.com');
    assert.equal(summary.pipeline.completeWorkflowSprintIntakes.total, 1);
    assert.equal(summary.pipeline.completeWorkflowSprintIntakes.bySource.linkedin, 1);
    assert.equal(summary.pipeline.completeWorkflowSprintIntakes.byCreator.reach_vb, 1);
    assert.equal(summary.pipeline.qualifiedWorkflowSprintLeads.total, 0);
    assert.equal(summary.attribution.acquisitionBySource.reddit, 1);
    assert.equal(summary.attribution.acquisitionByCreator.reach_vb, 1);
    assert.equal(summary.attribution.acquisitionByCommunity.ClaudeCode, 1);
    assert.equal(summary.attribution.acquisitionByPostId['1rsudq0'], 1);
    assert.equal(summary.attribution.acquisitionByCommentId.oa9mqjf, 1);
    assert.equal(summary.attribution.acquisitionByCampaignVariant.comment_problem_solution, 1);
    assert.equal(summary.attribution.acquisitionByOfferCode['REDDIT-EARLY'], 1);
    assert.equal(summary.attribution.paidByCampaign.reddit_launch, 1);
    assert.equal(summary.attribution.paidByCreator.reach_vb, 1);
    assert.equal(summary.attribution.paidByCommunity.ClaudeCode, 1);
    assert.equal(summary.attribution.paidByPostId['1rsudq0'], 1);
    assert.equal(summary.attribution.paidByCommentId.oa9mqjf, 1);

    advanceWorkflowSprintLead({
      leadId: workflowSprintLead.leadId,
      status: 'qualified',
      actor: 'operator',
      reviewedBy: 'operator@example.com',
      qualificationReview: {
        severityAndFrequency: 'The failure repeats in the current workflow.',
        measurableImpact: 'The team must repeat review work.',
        urgencyAndTrigger: 'The failure blocked the latest rollout.',
        decisionAuthority: 'The workflow owner can approve a scoped sprint.',
        budgetMechanism: 'The fixed price is reviewed before checkout.',
        offerFit: 'One workflow fits a bounded sprint.',
        proofRequired: 'Regression proof and an approval runbook are required.',
        nextStep: 'Review the one-workflow scope.',
        evidenceReferences: ['intake:billing-test'],
        zeroSpendStatus: 'proceed_zero_cost',
        priceUnderstandingConfirmed: true,
        workflowCount: 1,
        authorityConfirmed: true,
        urgencyDays: 14,
        budgetCents: 150000,
        readyToImplement: true,
      },
    }, { feedbackDir: testFeedbackDir });
    const qualifiedSummary = billing.getBillingSummary();
    assert.equal(qualifiedSummary.pipeline.completeWorkflowSprintIntakes.total, 1);
    assert.equal(qualifiedSummary.pipeline.qualifiedWorkflowSprintLeads.total, 1);
    assert.equal(qualifiedSummary.pipeline.qualifiedWorkflowSprintLeads.bySource.linkedin, 1);
    assert.equal(qualifiedSummary.pipeline.qualifiedWorkflowSprintLeads.byCreator.reach_vb, 1);

    const leadSnapshotsPath = path.join(testFeedbackDir, 'workflow-sprint-leads.jsonl');
    const snapshots = fs.readFileSync(leadSnapshotsPath, 'utf8').trim().split('\n').map(JSON.parse);
    const latest = snapshots[snapshots.length - 1];
    fs.appendFileSync(leadSnapshotsPath, `${JSON.stringify({
      ...latest,
      leadId: 'forged_qualified_lead',
      status: 'qualified',
      qualificationReview: { evidenceBased: true },
    })}\n`, 'utf8');
    const forgedSummary = billing.getBillingSummary();
    assert.equal(forgedSummary.pipeline.qualifiedWorkflowSprintLeads.total, 1);
    assert.equal(summary.attribution.paidByCampaignVariant.comment_problem_solution, 1);
    assert.equal(summary.attribution.paidByOfferCode['REDDIT-EARLY'], 1);
    assert.equal(summary.attribution.bookedRevenueBySourceCents.reddit, 4900);
    assert.equal(summary.attribution.bookedRevenueByCreatorCents.reach_vb, 4900);
    assert.equal(summary.attribution.bookedRevenueByCommunityCents.ClaudeCode, 4900);
    assert.equal(summary.attribution.bookedRevenueByPostIdCents['1rsudq0'], 4900);
    assert.equal(summary.attribution.bookedRevenueByCommentIdCents.oa9mqjf, 4900);
    assert.equal(summary.attribution.bookedRevenueByCampaignVariantCents.comment_problem_solution, 4900);
    assert.equal(summary.attribution.bookedRevenueByOfferCodeCents['REDDIT-EARLY'], 4900);
    assert.equal(summary.attribution.conversionByCreator.reach_vb, 1);
    assert.equal(summary.attribution.conversionByCommunity.ClaudeCode, 1);
    assert.equal(summary.attribution.conversionByPostId['1rsudq0'], 1);
    assert.equal(summary.attribution.conversionByCommentId.oa9mqjf, 1);
    assert.equal(summary.attribution.conversionByCampaignVariant.comment_problem_solution, 1);
    assert.equal(summary.attribution.conversionByOfferCode['REDDIT-EARLY'], 1);
    assert.equal(summary.keys.total, 2);
    assert.equal(summary.keys.active, 1);
    assert.equal(summary.keys.disabled, 1);
    assert.equal(summary.keys.totalUsage, 2);
    assert.equal(summary.keys.activeCustomers, 1);
    assert.equal(summary.keys.bySource.stripe_webhook_checkout_completed, 1);
    assert.equal(summary.keys.bySource.github_marketplace_purchased, 1);
    assert.equal(summary.keys.activeBySource.stripe_webhook_checkout_completed, 1);
    assert.ok(summary.funnel.firstPaidAt);
    assert.equal(summary.funnel.lastPaidEvent.customerId, 'cus_summary_a');
    assert.equal(summary.dataQuality.unreconciledPaidEvents, 0);

    const activeCustomer = summary.customers.find((entry) => entry.customerId === 'cus_summary_a');
    const disabledCustomer = summary.customers.find((entry) => entry.customerId === 'cus_summary_b');
    assert.equal(activeCustomer.activeKeys, 1);
    assert.equal(activeCustomer.usageCount, 2);
    assert.equal(disabledCustomer.activeKeys, 0);
    assert.equal(disabledCustomer.source, 'github_marketplace_purchased');
    assert.equal(disabledKey.customerId, 'cus_summary_b');
  });

  test('getBillingSummary reports newsletter subscribers separately from acquisition events', () => {
    const billing = requireFreshBilling('');
    fs.mkdirSync(testFeedbackDir, { recursive: true });
    writeNewsletterSubscribers([
      {
        email: 'first@example.com',
        subscribedAt: '2026-04-06T14:00:00.000Z',
        source: 'reddit',
        referrerHost: 'www.reddit.com',
        landingPath: '/',
        attribution: {
          source: 'reddit',
          campaign: 'reddit_launch',
          creator: 'reach_vb',
          community: 'ClaudeCode',
          postId: '1rsudq0',
          commentId: 'oa9mqjf',
          campaignVariant: 'comment_problem_solution',
          offerCode: 'REDDIT-EARLY',
        },
      },
      {
        email: 'second@example.com',
        subscribedAt: '2026-04-06T15:00:00.000Z',
        source: 'x',
        referrerHost: 'x.com',
        landingPath: '/',
        attribution: {
          source: 'x',
          campaign: 'x_launch',
        },
      },
    ]);

    const summary = billing.getBillingSummary();
    assert.equal(summary.newsletter.total, 2);
    assert.equal(summary.newsletter.uniqueSubscribers, 2);
    assert.equal(summary.newsletter.bySource.reddit, 1);
    assert.equal(summary.newsletter.bySource.x, 1);
    assert.equal(summary.newsletter.byCampaign.reddit_launch, 1);
    assert.equal(summary.newsletter.byCampaign.x_launch, 1);
    assert.equal(summary.newsletter.byCreator.reach_vb, 1);
    assert.equal(summary.newsletter.byCommunity.ClaudeCode, 1);
    assert.equal(summary.newsletter.byPostId['1rsudq0'], 1);
    assert.equal(summary.newsletter.byCommentId.oa9mqjf, 1);
    assert.equal(summary.newsletter.byCampaignVariant.comment_problem_solution, 1);
    assert.equal(summary.newsletter.byOfferCode['REDDIT-EARLY'], 1);
    assert.equal(summary.newsletter.latestSubscriber.email, 'second@example.com');
    assert.equal(summary.trafficMetrics.newsletterSignups, 2);
  });

  test('getBillingSummary counts email accounts separately from checkout sessions', () => {
    const billing = requireFreshBilling('');
    fs.mkdirSync(testFeedbackDir, { recursive: true });
    writeNewsletterSubscribers([
      {
        email: 'buyer@client.dev',
        subscribedAt: new Date().toISOString(),
        source: 'site',
      },
    ]);
    fs.writeFileSync(path.join(testFeedbackDir, 'auth-sessions.json'), JSON.stringify({
      owner: {
        subjectType: 'admin',
        ssoEmail: 'iganapolsky@gmail.com',
        createdAt: Date.now(),
      },
      real: {
        subjectType: 'sso_free',
        ssoProvider: 'google',
        ssoEmail: 'founder@agency.dev',
        createdAt: Date.now(),
      },
    }));
    fs.writeFileSync(testFunnelLedgerPath, `${JSON.stringify({
      timestamp: new Date().toISOString(),
      stage: 'acquisition',
      event: 'checkout_session_created',
      evidence: 'cs_anon',
    })}\n`);

    const summary = billing.getBillingSummary();
    assert.equal(summary.signups.checkoutSessionsCreated, 1);
    assert.equal(summary.signups.uniqueLeads, 1);
    assert.equal(summary.signups.emailSignups, 2);
    assert.equal(summary.signups.metricKind, 'checkout_sessions_are_not_email_accounts');
  });

  test('handleGithubWebhook records paid order with unknown amount when plan pricing is not configured', () => {
    const billing = require('../scripts/billing');
    billing.handleGithubWebhook({
      action: 'purchased',
      marketplace_purchase: {
        account: { type: 'User', id: 42, login: 'octocat' },
        plan: { id: 1, name: 'Pro' },
      },
    });

    const revenueEvents = readRevenueEvents();
    assert.equal(revenueEvents.length, 1);
    assert.equal(revenueEvents[0].provider, 'github_marketplace');
    assert.equal(revenueEvents[0].amountKnown, false);
    assert.equal(revenueEvents[0].amountCents, null);
  });

  test('handleGithubWebhook records booked revenue when plan pricing is configured', () => {
    process.env.THUMBGATE_GITHUB_MARKETPLACE_PLAN_PRICES_JSON = JSON.stringify({
      7: { amountCents: 4900, currency: 'USD', recurringInterval: null },
    });
    const billing = requireFreshBilling('');
    billing.handleGithubWebhook({
      action: 'purchased',
      marketplace_purchase: {
        account: { type: 'Organization', id: 77, login: 'team' },
        plan: { id: 7, name: 'Pro' },
      },
    });

    const revenueEvents = readRevenueEvents();
    assert.equal(revenueEvents.length, 1);
    assert.equal(revenueEvents[0].amountKnown, true);
    assert.equal(revenueEvents[0].amountCents, 4900);
    assert.equal(revenueEvents[0].currency, 'USD');
    assert.equal(revenueEvents[0].recurringInterval, null);
  });

  test('a free GitHub Marketplace plan keeps its row and reconciles, but is not an external paid order', () => {
    const billing = requireFreshBilling('');
    billing.handleGithubWebhook({
      action: 'purchased',
      marketplace_purchase: {
        billing_cycle: 'monthly',
        account: { type: 'User', id: 79, login: 'free-plan' },
        plan: { id: 9, name: 'Free', price_model: 'FREE', monthly_price_in_cents: 0 },
      },
    });

    const summary = billing.getBusinessAnalytics({});
    assert.equal(summary.revenue.paidOrders, 1);
    assert.equal(summary.revenue.unreconciledPaidEvents, 0);
    assert.equal(summary.revenue.external.paidOrders, 0);
  });

  test('handleGithubWebhook records booked revenue from webhook plan pricing before env mapping', () => {
    const billing = requireFreshBilling('');
    billing.handleGithubWebhook({
      action: 'purchased',
      marketplace_purchase: {
        billing_cycle: 'monthly',
        account: { type: 'Organization', id: 78, login: 'webhook-priced' },
        plan: {
          id: 8,
          name: 'Pro',
          monthly_price_in_cents: 4900,
          yearly_price_in_cents: 49000,
          price_model: 'FLAT_RATE'
        },
      },
    });

    const revenueEvents = readRevenueEvents();
    assert.equal(revenueEvents.length, 1);
    assert.equal(revenueEvents[0].amountKnown, true);
    assert.equal(revenueEvents[0].amountCents, 4900);
    assert.equal(revenueEvents[0].currency, 'USD');
    assert.equal(revenueEvents[0].recurringInterval, 'month');
  });

  test('getBillingSummary reports github marketplace webhook pricing coverage', () => {
    const billing = requireFreshBilling('');
    const summary = billing.getBillingSummary();

    assert.equal(summary.coverage.providerCoverage.githubMarketplace, 'webhook_or_configured_plan_prices');
  });

  test('getBillingSummary backfills legacy github marketplace amounts from configured plan pricing at read time', () => {
    process.env.THUMBGATE_GITHUB_MARKETPLACE_PLAN_PRICES_JSON = JSON.stringify({
      70: { amountCents: 4900, currency: 'USD', recurringInterval: 'month' },
    });
    const billing = requireFreshBilling('');
    fs.writeFileSync(testRevenueLedgerPath, `${JSON.stringify({
      timestamp: '2026-03-19T12:00:00.000Z',
      provider: 'github_marketplace',
      event: 'github_marketplace_purchased',
      status: 'paid',
      orderId: 'marketplace_order_backfill_preview',
      evidence: 'marketplace_order_backfill_preview',
      customerId: 'github_org_70',
      amountCents: null,
      currency: null,
      amountKnown: false,
      recurringInterval: null,
      attribution: { source: 'github_marketplace' },
      metadata: {
        planId: 70,
        planName: 'Pro',
        marketplaceOrderId: 'marketplace_order_backfill_preview',
      },
    })}\n`, 'utf-8');

    const preview = billing.repairGithubMarketplaceRevenueLedger();
    const summary = billing.getBillingSummary();
    const revenueEvents = readRevenueEvents();

    assert.equal(preview.write, false);
    assert.equal(preview.wrote, false);
    assert.equal(preview.repaired, 1);
    assert.equal(preview.repairs[0].amountCents, 4900);
    assert.equal(preview.repairs[0].pricingSource, 'configured_plan_price');
    assert.equal(summary.revenue.bookedRevenueCents, 4900);
    assert.equal(summary.revenue.amountKnownOrders, 1);
    assert.equal(summary.revenue.amountUnknownOrders, 0);
    assert.equal(revenueEvents[0].amountKnown, false);
    assert.equal(revenueEvents[0].amountCents, null);
  });

  test('repairGithubMarketplaceRevenueLedger writes repaired github marketplace amounts into the local ledger', () => {
    process.env.THUMBGATE_GITHUB_MARKETPLACE_PLAN_PRICES_JSON = JSON.stringify({
      71: { amountCents: 9900, currency: 'USD', recurringInterval: 'year' },
    });
    const billing = requireFreshBilling('');
    fs.writeFileSync(testRevenueLedgerPath, `${JSON.stringify({
      timestamp: '2026-03-19T12:30:00.000Z',
      provider: 'github_marketplace',
      event: 'github_marketplace_purchased',
      status: 'paid',
      orderId: 'marketplace_order_backfill_write',
      evidence: 'marketplace_order_backfill_write',
      customerId: 'github_org_71',
      amountCents: null,
      currency: null,
      amountKnown: false,
      recurringInterval: null,
      attribution: { source: 'github_marketplace' },
      metadata: {
        planId: 71,
        planName: 'Annual Pro',
        marketplaceOrderId: 'marketplace_order_backfill_write',
      },
    })}\n`, 'utf-8');

    const repair = billing.repairGithubMarketplaceRevenueLedger({ write: true });
    const revenueEvents = readRevenueEvents();

    assert.equal(repair.write, true);
    assert.equal(repair.wrote, true);
    assert.equal(repair.repaired, 1);
    assert.equal(revenueEvents[0].amountKnown, true);
    assert.equal(revenueEvents[0].amountCents, 9900);
    assert.equal(revenueEvents[0].currency, 'USD');
    assert.equal(revenueEvents[0].recurringInterval, 'year');
    assert.equal(revenueEvents[0].metadata.githubMarketplaceAmountSource, 'configured_plan_price');
    assert.ok(revenueEvents[0].metadata.githubMarketplaceAmountResolvedAt);
  });

  test('getBillingSummary derives paid orders from paid provider events when revenue ledger is missing', () => {
    const billing = require('../scripts/billing');
    billing.appendFunnelEvent({
      stage: 'paid',
      event: 'github_marketplace_purchased',
      evidence: 'marketplace_order_derived',
      metadata: {
        provider: 'github_marketplace',
        customerId: 'github_user_derived',
        marketplaceOrderId: 'marketplace_order_derived',
        source: 'github_marketplace',
      },
    });

    const summary = billing.getBillingSummary();
    assert.equal(summary.revenue.paidProviderEvents, 1);
    assert.equal(summary.revenue.paidOrders, 1);
    assert.equal(summary.revenue.bookedRevenueCents, 0);
    assert.equal(summary.revenue.amountKnownCoverageRate, 0);
    assert.equal(summary.revenue.derivedPaidOrders, 1);
    assert.equal(summary.dataQuality.unreconciledPaidEvents, 0);
  });
  test('getBillingSummary applies today window across revenue, telemetry, and sprint leads', () => {
    const billing = require('../scripts/billing');
    const telemetryPath = path.join(testFeedbackDir, 'telemetry-pings.jsonl');
    const leadsPath = path.join(testFeedbackDir, 'workflow-sprint-leads.jsonl');

    billing.provisionApiKey('cus_window_summary', {
      installId: 'inst_window_summary',
      source: 'stripe_webhook_checkout_completed',
    });

    fs.mkdirSync(testFeedbackDir, { recursive: true });
    fs.writeFileSync(testFunnelLedgerPath, [
      JSON.stringify({
        timestamp: '2026-03-18T23:30:00.000Z',
        stage: 'acquisition',
        event: 'checkout_session_created',
        installId: 'inst_old_summary',
        traceId: 'trace_old_summary',
        evidence: 'sess_old_summary',
        metadata: {
          customerId: 'cus_old_summary',
          source: 'reddit',
          utmSource: 'reddit',
          utmCampaign: 'old_launch',
        },
      }),
      JSON.stringify({
        timestamp: '2026-03-19T10:00:00.000Z',
        stage: 'acquisition',
        event: 'checkout_session_created',
        installId: 'inst_window_summary',
        traceId: 'trace_window_summary',
        evidence: 'sess_window_summary',
        metadata: {
          customerId: 'cus_window_summary',
          source: 'website',
          utmSource: 'website',
          utmCampaign: 'today_launch',
        },
      }),
      JSON.stringify({
        timestamp: '2026-03-19T10:05:00.000Z',
        stage: 'paid',
        event: 'stripe_checkout_completed',
        installId: 'inst_window_summary',
        traceId: 'trace_window_summary',
        evidence: 'cs_window_summary',
        metadata: {
          customerId: 'cus_window_summary',
          source: 'website',
          utmSource: 'website',
          utmCampaign: 'today_launch',
        },
      }),
      '',
    ].join('\n'));
    fs.writeFileSync(testRevenueLedgerPath, [
      JSON.stringify({
        timestamp: '2026-03-18T23:40:00.000Z',
        provider: 'stripe',
        event: 'stripe_checkout_completed',
        status: 'paid',
        orderId: 'cs_old_summary',
        evidence: 'cs_old_summary',
        customerId: 'cus_old_summary',
        installId: 'inst_old_summary',
        traceId: 'trace_old_summary',
        amountCents: 9900,
        currency: 'USD',
        amountKnown: true,
        recurringInterval: null,
        attribution: {
          source: 'reddit',
          utmSource: 'reddit',
          utmCampaign: 'old_launch',
        },
        metadata: {},
      }),
      JSON.stringify({
        timestamp: '2026-03-19T10:05:00.000Z',
        provider: 'stripe',
        event: 'stripe_checkout_completed',
        status: 'paid',
        orderId: 'cs_window_summary',
        evidence: 'cs_window_summary',
        customerId: 'cus_window_summary',
        installId: 'inst_window_summary',
        traceId: 'trace_window_summary',
        amountCents: 4900,
        currency: 'USD',
        amountKnown: true,
        recurringInterval: null,
        attribution: {
          source: 'website',
          utmSource: 'website',
          utmCampaign: 'today_launch',
        },
        metadata: {},
      }),
      '',
    ].join('\n'));
    fs.writeFileSync(leadsPath, [
      JSON.stringify({
        leadId: 'lead_old_summary',
        submittedAt: '2026-03-18T20:00:00.000Z',
        status: 'new',
        offer: 'workflow_hardening_sprint',
        contact: {
          email: 'old@example.com',
          company: 'Old Co',
        },
        qualification: {
          workflow: 'Old workflow',
          owner: 'Old owner',
          blocker: 'Old blocker',
          runtime: 'Claude Code',
          note: null,
        },
        attribution: {
          source: 'reddit',
          utmSource: 'reddit',
          utmCampaign: 'old_launch',
        },
      }),
      JSON.stringify({
        leadId: 'lead_window_summary',
        submittedAt: '2026-03-19T11:00:00.000Z',
        status: 'new',
        offer: 'workflow_hardening_sprint',
        contact: {
          email: 'today@example.com',
          company: 'Today Co',
        },
        qualification: {
          workflow: 'Today workflow',
          owner: 'Today owner',
          blocker: 'Today blocker',
          runtime: 'Claude Code',
          note: null,
        },
        attribution: {
          source: 'linkedin',
          utmSource: 'linkedin',
          utmCampaign: 'today_launch',
        },
      }),
      '',
    ].join('\n'));
    fs.writeFileSync(telemetryPath, [
      JSON.stringify({
        receivedAt: '2026-03-18T22:00:00.000Z',
        eventType: 'landing_page_view',
        clientType: 'web',
        acquisitionId: 'acq_old_summary',
        visitorId: 'visitor_old_summary',
        sessionId: 'session_old_summary',
        source: 'reddit',
        page: '/',
      }),
      JSON.stringify({
        receivedAt: '2026-03-19T09:55:00.000Z',
        eventType: 'landing_page_view',
        clientType: 'web',
        acquisitionId: 'acq_window_summary',
        visitorId: 'visitor_window_summary',
        sessionId: 'session_window_summary',
        source: 'website',
        page: '/',
      }),
      JSON.stringify({
        receivedAt: '2026-03-19T10:00:00.000Z',
        eventType: 'checkout_start',
        clientType: 'web',
        acquisitionId: 'acq_window_summary',
        visitorId: 'visitor_window_summary',
        sessionId: 'session_window_summary',
        source: 'website',
        ctaId: 'pricing_pro',
      }),
      JSON.stringify({
        receivedAt: '2026-03-19T10:03:00.000Z',
        eventType: 'diagnostic_checkout_confirmed',
        clientType: 'web',
        acquisitionId: 'acq_window_diagnostic',
        visitorId: 'visitor_window_diagnostic',
        sessionId: 'session_window_diagnostic',
        source: 'diagnostic_page',
        utmCampaign: 'sprint_diagnostic',
        ctaId: 'diagnostic_hero_paid',
        linkSlug: 'diagnostic-pay',
      }),
      JSON.stringify({
        receivedAt: '2026-03-19T10:06:00.000Z',
        eventType: 'checkout_paid_confirmed',
        clientType: 'web',
        acquisitionId: 'acq_window_summary',
        visitorId: 'visitor_window_summary',
        sessionId: 'session_window_summary',
        traceId: 'trace_window_summary',
      }),
      '',
    ].join('\n'));

    const summary = billing.getBillingSummary({
      window: 'today',
      timeZone: 'UTC',
      now: '2026-03-19T18:00:00.000Z',
    });

    assert.equal(summary.window.window, 'today');
    assert.equal(summary.window.startLocalDate, '2026-03-19');
    assert.equal(summary.signups.total, 1);
    assert.equal(summary.revenue.paidOrders, 1);
    assert.equal(summary.revenue.bookedRevenueCents, 4900);
    assert.equal(summary.pipeline.workflowSprintLeads.total, 1);
    assert.equal(summary.pipeline.workflowSprintLeads.bySource.linkedin, 1);
    assert.equal(summary.trafficMetrics.pageViews, 1);
    assert.equal(summary.trafficMetrics.checkoutStarts, 2);
    assert.equal(summary.ctas.diagnosticCheckoutStarts, 1);
    assert.equal(summary.trafficMetrics.checkoutPaidConfirmations, 1);
    assert.equal(summary.sourceDiagnostics.files.keyStore.activeMode, 'primary');
    assert.equal(summary.sourceDiagnostics.files.funnelLedger.activeMode, 'primary');
    assert.equal(summary.sourceDiagnostics.files.revenueLedger.activeMode, 'primary');
    assert.equal(summary.sourceDiagnostics.files.telemetry.activeMode, 'primary');
    assert.equal(summary.sourceDiagnostics.mixedRoots, false);
    assert.deepEqual(summary.sourceDiagnostics.warnings, []);
    assert.equal(summary.keys.scope, 'current_state');
    assert.equal(summary.keys.windowed, false);
  });

  test('getBillingSummaryLive includes Stripe-reconciled historical revenue without claiming money today', async () => {
    process.env._TEST_STRIPE_RECONCILED_REVENUE_EVENTS_JSON = JSON.stringify([
      {
        timestamp: '2025-11-18T10:36:00.000Z',
        provider: 'stripe',
        event: 'stripe_charge_reconciled',
        status: 'paid',
        orderId: 'ch_hist_001',
        evidence: 'ch_hist_001',
        customerId: 'cus_hist_001',
        amountCents: 1000,
        currency: 'USD',
        amountKnown: true,
        recurringInterval: 'month',
        attribution: {
          source: 'stripe_reconciled',
        },
        metadata: {
          stripeReconciled: true,
          priceId: 'price_hist_001',
          productId: 'prod_hist_001',
        },
      },
    ]);

    const billing = requireFreshBilling('');
    const summary = await billing.getBillingSummaryLive();

    assert.equal(summary.revenue.bookedRevenueCents, 1000);
    assert.equal(summary.revenue.bookedRevenueTodayCents, 0);
    assert.equal(summary.revenue.paidOrders, 1);
    assert.equal(summary.revenue.paidOrdersToday, 0);
    assert.equal(summary.revenue.processorReconciledOrders, 1);
    assert.equal(summary.revenue.processorReconciledRevenueCents, 1000);
    assert.equal(summary.coverage.providerCoverage.stripe, 'booked_revenue+processor_reconciled');

    const todaySummary = await billing.getBillingSummaryLive({
      window: 'today',
      timeZone: 'UTC',
      now: '2026-05-04T12:00:00.000Z',
    });
    assert.equal(todaySummary.revenue.bookedRevenueCents, 0);
    assert.equal(todaySummary.revenue.paidOrders, 0);
    assert.equal(todaySummary.revenue.processorReconciledOrders, 0);
  });

  test('getBillingSummariesLive reconciles Stripe once for every requested analytics window', async () => {
    const billing = requireFreshBilling('');
    let reconciliationCalls = 0;
    const summaries = await billing.getBillingSummariesLive({
      today: {
        window: 'today',
        timeZone: 'UTC',
        now: '2026-07-16T12:00:00.000Z',
      },
      '30d': {
        window: '30d',
        timeZone: 'UTC',
        now: '2026-07-16T12:00:00.000Z',
      },
      lifetime: {
        window: 'lifetime',
        timeZone: 'UTC',
        now: '2026-07-16T12:00:00.000Z',
      },
    }, {
      listStripeReconciledRevenueEventsFn: async () => {
        reconciliationCalls += 1;
        return [];
      },
    });

    assert.equal(reconciliationCalls, 1);
    assert.equal(summaries.today.window.window, 'today');
    assert.equal(summaries['30d'].window.window, '30d');
    assert.equal(summaries.lifetime.window.window, 'lifetime');
  });

  test('getBillingSummariesLive logs where a slow summary spent its time, and stays quiet when fast', async () => {
    const billing = requireFreshBilling('');
    const request = { summary: { window: 'today', timeZone: 'UTC', now: '2026-07-16T12:00:00.000Z' } };
    const lines = [];
    await billing.getBillingSummariesLive(request, {
      listStripeReconciledRevenueEventsFn: async () => [],
      listStripeCheckoutSessionDepthFn: async () => null,
      listStripeCheckoutOrdersFn: async () => [],
      logPhases: (line) => lines.push(line),
      slowPhaseMs: 0,
    });
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^\[billing-summary\] slow: total \d+ ms = Stripe reconcile \d+ ms, Stripe session depth done at \d+ ms, checkout listing done at \d+ ms, local ledgers \d+ ms \(1 window\)$/);

    const quiet = [];
    await billing.getBillingSummariesLive(request, {
      listStripeReconciledRevenueEventsFn: async () => [],
      listStripeCheckoutSessionDepthFn: async () => null,
      listStripeCheckoutOrdersFn: async () => [],
      logPhases: (line) => quiet.push(line),
      slowPhaseMs: 60000,
    });
    assert.deepEqual(quiet, []);
  });

  test('summary with shared ledger reads equals the old per-read summary and still sees a payment appended later', () => {
    setupTempStore();
    const billing = requireFreshBilling('');
    const opts = { window: 'lifetime', timeZone: 'UTC', now: '2026-07-16T12:00:00.000Z' };
    const strip = (summary) => JSON.parse(JSON.stringify({ ...summary, generatedAt: null }));
    billing.appendFunnelEvent({ stage: 'acquisition', event: 'landing_view', installId: 'inst_a', metadata: { source: 'example' } });
    billing.appendFunnelEvent({ stage: 'activation', event: 'checkout_start', installId: 'inst_a', metadata: { source: 'example' } });

    const prev = process.env.THUMBGATE_SUMMARY_SHARED_READ;
    try {
      process.env.THUMBGATE_SUMMARY_SHARED_READ = '0';
      const old = strip(billing.getBillingSummary(opts));
      delete process.env.THUMBGATE_SUMMARY_SHARED_READ;
      const shared = strip(billing.getBillingSummary(opts));
      assert.deepEqual(shared, old);

      billing.appendFunnelEvent({ stage: 'acquisition', event: 'landing_view', installId: 'inst_b', metadata: { source: 'example' } });
      const after = strip(billing.getBillingSummary(opts));
      assert.notDeepEqual(after, shared, 'a ledger row appended after one summary must show in the next');

      // The sharing is real: one summary reads the funnel ledger file once, not several times.
      const funnelPath = billing.CONFIG.FUNNEL_LEDGER_PATH;
      const countFunnelReads = (flag) => {
        if (flag === undefined) delete process.env.THUMBGATE_SUMMARY_SHARED_READ;
        else process.env.THUMBGATE_SUMMARY_SHARED_READ = flag;
        const realRead = fs.readFileSync;
        let reads = 0;
        fs.readFileSync = function patchedRead(target, ...rest) {
          if (target === funnelPath) reads += 1;
          return realRead.call(this, target, ...rest);
        };
        try {
          billing.getBillingSummary(opts);
        } finally {
          fs.readFileSync = realRead;
        }
        return reads;
      };
      const sharedReads = countFunnelReads(undefined);
      const oldReads = countFunnelReads('0');
      assert.equal(sharedReads, 1, 'shared: one read of the funnel ledger per summary');
      assert.ok(oldReads > 1, 'without sharing the funnel ledger is read more than once, got ' + oldReads);
    } finally {
      if (prev === undefined) delete process.env.THUMBGATE_SUMMARY_SHARED_READ;
      else process.env.THUMBGATE_SUMMARY_SHARED_READ = prev;
      cleanupTempStore();
    }
  });
});

describe('billing.js — rotateApiKey', () => {
  test('rotateApiKey rotates key and disables old one', () => {
    const keyStorePath = setupTempStore();
    const billing = requireFreshBilling('');
    const p1 = billing.provisionApiKey('cus_rot');
    const oldKey = p1.key;
    const rot = billing.rotateApiKey(oldKey);
    assert.equal(rot.rotated, true);
    assert.ok(rot.key.startsWith('tg_'));
    assert.notEqual(rot.key, oldKey);
    assert.equal(billing.validateApiKey(oldKey).valid, false);
    assert.equal(billing.validateApiKey(rot.key).valid, true);
    cleanupTempStore();
  });
});

describe('API server — /v1/billing/* routes', () => {
  let server, port, billing;
  before(async () => {
    process.env.THUMBGATE_ALLOW_INSECURE = 'true';
    process.env._TEST_API_KEYS_PATH = testApiKeysPath;
    process.env._TEST_FUNNEL_LEDGER_PATH = testFunnelLedgerPath;
    process.env._TEST_LOCAL_CHECKOUT_SESSIONS_PATH = testLocalCheckoutSessionsPath;

    delete require.cache[require.resolve('../src/api/server')];
    delete require.cache[require.resolve('../scripts/billing')];
    
    const { startServer: freshStart } = require('../src/api/server');
    const started = await freshStart({ port: 0 });
    server = started.server;
    port = started.port;
    billing = require('../scripts/billing');
  });
  after(async () => {
    await new Promise(r => server.close(r));
    delete process.env.THUMBGATE_ALLOW_INSECURE;
  });

  test('POST /v1/billing/checkout returns sessionId', async () => {
    // The human-click gate: a same-origin page fetches a single-use token first.
    const tokenRes = await fetch(`http://localhost:${port}/v1/checkout/click-token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: `http://localhost:${port}` },
      body: JSON.stringify({ buttonId: 'api_test', landingPage: '/pricing' })
    });
    const { token } = await tokenRes.json();
    const res = await fetch(`http://localhost:${port}/v1/billing/checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-ThumbGate-Click-Token': token },
      body: JSON.stringify({ installId: 'inst_api', customerEmail: 'buyer@example.com' })
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    const body = await res.json();
    assert.ok(body && body.sessionId && body.sessionId.startsWith('test_session_'));
    assert.match(body.traceId, /^checkout_/);
    assert.equal(res.headers.get('x-thumbgate-trace-id'), body.traceId);
  });
});

describe('billing.js — withTimeout helper', () => {
  test('resolves when promise settles before timeout', async () => {
    const billing = requireFreshBilling('');
    const result = await billing._withTimeout(Promise.resolve('ok'), 1000);
    assert.equal(result, 'ok');
  });

  test('rejects with timeout error when promise exceeds timeout', async () => {
    const billing = requireFreshBilling('');
    const slow = new Promise((resolve) => setTimeout(() => resolve('late'), 5000));
    await assert.rejects(
      () => billing._withTimeout(slow, 50),
      (err) => {
        assert.ok(err.message.includes('Stripe API timeout after 50ms'));
        return true;
      }
    );
  });

  test('rejects with original error when promise rejects before timeout', async () => {
    const billing = requireFreshBilling('');
    await assert.rejects(
      () => billing._withTimeout(Promise.reject(new Error('stripe_err')), 5000),
      (err) => {
        assert.equal(err.message, 'stripe_err');
        return true;
      }
    );
  });
});

describe('billing.js — getBillingSummaryLive fallback paths', () => {
  beforeEach(() => {
    clearBillingArtifacts();
  });

  test('returns default object with stripe_timeout error when options getter throws timeout', async () => {
    const billing = requireFreshBilling('');
    const trap = Object.create(null, {
      poisoned: {
        get() { throw new Error('Stripe API timeout after 5000ms'); },
        enumerable: true,
      },
    });

    const summary = await billing.getBillingSummaryLive(trap);

    assert.equal(summary.error, 'stripe_timeout');
    assert.ok(summary.message.includes('Stripe API timeout'));
    assert.equal(summary.revenue.total, 0);
    assert.equal(summary.revenue.mrr, 0);
    assert.deepEqual(summary.revenue.events, []);
    assert.deepEqual(summary.customers, []);
  });

  test('returns default object with billing_summary_error on non-timeout errors', async () => {
    const billing = requireFreshBilling('');
    const trap = Object.create(null, {
      poisoned: {
        get() { throw new Error('unexpected failure'); },
        enumerable: true,
      },
    });

    const summary = await billing.getBillingSummaryLive(trap);

    assert.equal(summary.error, 'billing_summary_error');
    assert.equal(summary.message, 'unexpected failure');
    assert.equal(summary.revenue.total, 0);
    assert.equal(summary.usage.totalUsage, 0);
  });

  test('returns default object when error has no message property', async () => {
    const billing = requireFreshBilling('');
    const trap = Object.create(null, {
      poisoned: {
        get() { throw null; },
        enumerable: true,
      },
    });

    const summary = await billing.getBillingSummaryLive(trap);

    assert.equal(summary.error, 'billing_summary_error');
    assert.equal(summary.message, 'Unknown error');
  });
});

describe('billing.js — listStripeReconciledRevenueEvents edge cases', () => {
  beforeEach(() => {
    clearBillingArtifacts();
  });

  test('returns empty array when STRIPE_SECRET_KEY is missing', async () => {
    delete process.env._TEST_STRIPE_RECONCILED_REVENUE_EVENTS_JSON;
    const billing = requireFreshBilling('');
    const events = await billing.listStripeReconciledRevenueEvents();
    assert.deepEqual(events, []);
  });

  test('returns test events from env var when set', async () => {
    process.env._TEST_STRIPE_RECONCILED_REVENUE_EVENTS_JSON = JSON.stringify([
      { provider: 'stripe', event: 'stripe_charge_reconciled', orderId: 'ch_test_1' },
    ]);
    const billing = requireFreshBilling('');
    const events = await billing.listStripeReconciledRevenueEvents();
    assert.equal(events.length, 1);
    assert.equal(events[0].orderId, 'ch_test_1');
  });

  test('returns empty array when env var has invalid JSON', async () => {
    process.env._TEST_STRIPE_RECONCILED_REVENUE_EVENTS_JSON = 'not-json{{{';
    const billing = requireFreshBilling('');
    const events = await billing.listStripeReconciledRevenueEvents();
    assert.deepEqual(events, []);
  });

  test('live billing summary falls back when Stripe reconciliation exceeds budget', async () => {
    const restore = installStripeMock(() => ({
      prices: {
        retrieve: () => new Promise(() => {}),
        list: () => new Promise(() => {}),
      },
      charges: {
        list: () => new Promise(() => {}),
      },
    }));
    process.env.STRIPE_PRICE_ID = 'price_timeout_probe';
    try {
      const billing = requireFreshBilling('sk_live_timeout_probe');
      const startedAt = Date.now();
      const summary = await billing.getBillingSummaryLive({ stripeReconciliationTimeoutMs: 5 });

      assert.ok(Date.now() - startedAt < 500);
      assert.equal(summary.error, undefined);
      assert.equal(summary.coverage.source, 'funnel_ledger+revenue_ledger+key_store+workflow_sprint_leads');
    } finally {
      restore();
      process.env.STRIPE_PRICE_ID = '';
    }
  });
});

test('Pro checkout starts the 14-day trial with no card up front (monthly and annual), and pay-now Pro still collects a card', () => {
  const billing = require('../scripts/billing');
  const build = (checkoutMetadata) => billing._buildCheckoutSessionPayload({
    successUrl: 'https://example.com/success',
    cancelUrl: 'https://example.com/cancel',
    checkoutMetadata,
  });
  for (const billingCycle of ['monthly', 'annual']) {
    const pro = build({ traceId: 't_pro_no_card_' + billingCycle, planId: 'pro', billingCycle });
    assert.equal(pro.payment_method_collection, 'if_required', billingCycle);
    assert.equal(pro.subscription_data.trial_period_days, 14, billingCycle);
    assert.deepEqual(pro.subscription_data.trial_settings, { end_behavior: { missing_payment_method: 'cancel' } }, billingCycle);
    assert.match(pro.custom_text.submit.message, /No card needed today\. Add one by day 14 to keep Pro; without one the trial simply ends\./, billingCycle);
    assert.doesNotMatch(pro.custom_text.submit.message, /Your card is charged on day 14/, billingCycle);
  }
  // Opting out of the trial (metadata trial=0) returns to pay-now, which still takes a card.
  const payNow = build({ traceId: 't_pro_pay_now', planId: 'pro', trial: '0' });
  assert.equal(payNow.payment_method_collection, 'always');
  assert.equal(payNow.subscription_data, undefined);
});

test('Team checkout starts a 14-day trial with no card up front; the seat price is found or created by lookup key', async () => {
  const billing = require('../scripts/billing');
  const team = billing._buildCheckoutSessionPayload({
    successUrl: 'https://example.com/success',
    cancelUrl: 'https://example.com/cancel',
    checkoutMetadata: { traceId: 't_team_trial', planId: 'team', seatCount: 5 },
  });
  assert.equal(team.payment_method_collection, 'if_required');
  assert.equal(team.subscription_data.trial_period_days, 14);
  assert.equal(team.line_items[0].quantity, 5);
  const created = [];
  const stripe = {
    prices: {
      list: async () => ({ data: [] }),
      create: async (args) => { created.push(args); return { id: 'price_team_new' }; },
    },
    products: { list: async () => ({ data: [{ name: 'ThumbGate Team' }].map((p) => ({ ...p, id: 'prod_team' })) }) },
  };
  assert.equal(await billing._ensureTeamSeatPrice(stripe), 'price_team_new');
  assert.equal(created[0].unit_amount, 2400);
  assert.equal(created[0].lookup_key, 'thumbgate_team_seat_24_monthly');
  assert.equal(await billing._ensureTeamSeatPrice(stripe), 'price_team_new');
  assert.equal(created.length, 1);
});

test('overlapping Team seat price lookups create the price once per process', async () => {
  const billing = require('../scripts/billing');
  billing._resetTeamSeatPriceCache();
  let creates = 0;
  const stripe = {
    prices: {
      list: async () => { await new Promise((r) => setImmediate(r)); return { data: [] }; },
      create: async () => { creates += 1; await new Promise((r) => setImmediate(r)); return { id: 'price_team_once' }; },
    },
    products: { list: async () => ({ data: [{ id: 'prod_team', name: 'ThumbGate Team' }] }) },
  };
  const ids = await Promise.all([billing._ensureTeamSeatPrice(stripe), billing._ensureTeamSeatPrice(stripe), billing._ensureTeamSeatPrice(stripe)]);
  assert.deepEqual(ids, ['price_team_once', 'price_team_once', 'price_team_once']);
  assert.equal(creates, 1);
  billing._resetTeamSeatPriceCache();
});

test('Team seat price creation converges on the key holder and falls back to the created price', async () => {
  const billing = require('../scripts/billing');
  billing._resetTeamSeatPriceCache();
  const right = (id) => ({ id, active: true, unit_amount: 2400, currency: 'usd', recurring: { interval: 'month', interval_count: 1 } });
  let listCalls = 0;
  const products = { list: async () => ({ data: [{ id: 'prod_team', name: 'ThumbGate Team' }] }) };
  const stripe = {
    prices: {
      list: async () => { listCalls += 1; return { data: listCalls === 1 ? [] : [right('price_winner')] }; },
      create: async () => ({ id: 'price_loser' }),
    },
    products,
  };
  assert.equal(await billing._ensureTeamSeatPrice(stripe), 'price_winner');
  billing._resetTeamSeatPriceCache();
  let n = 0;
  const failing = { prices: { list: async () => { n += 1; if (n === 1) return { data: [] }; throw new Error('read failed'); }, create: async () => ({ id: 'price_kept' }) }, products };
  assert.equal(await billing._ensureTeamSeatPrice(failing), 'price_kept');
  billing._resetTeamSeatPriceCache();
});

describe('billing.js — a sale is one order, at checkout or when a trial converts', () => {
  const now = () => Math.floor(Date.now() / 1000);
  const DAY = 86400;
  const buyer = { email: 'buyer@acme-corp.io', name: 'Buyer' };
  const price = (id, product, cents, extra = {}) => ({ id, product, unit_amount: cents, recurring: { interval: 'month' }, active: true, ...extra });
  let restore;

  beforeEach(() => {
    clearBillingArtifacts();
    process.env.THUMBGATE_ALLOW_UNSIGNED_STRIPE_WEBHOOKS = '1';
  });
  afterEach(() => {
    delete process.env.THUMBGATE_ALLOW_UNSIGNED_STRIPE_WEBHOOKS;
    delete process.env.THUMBGATE_OWNER_EMAILS;
    if (restore) restore();
    restore = null;
  });

  // Fake Stripe account: Pro and Team on separate products, charges with no `invoice` field.
  function world() {
    const state = { sessions: [], charges: [], invoices: [], subscriptions: [], invoicePages: null, pastFirstPage: [] };
    const fake = {
      prices: {
        list: async (params) => (params?.lookup_keys
          ? { data: state.pastFirstPage.filter((p) => params.lookup_keys.includes(p.lookup_key)) }
          : { data: state.prices, has_more: state.pastFirstPage.length > 0 }),
        retrieve: async (id) => { throw new Error(`no price ${id}`); },
      },
      charges: { list: async () => ({ data: state.charges }) },
      subscriptions: { list: async () => ({ data: state.subscriptions }), retrieve: async () => ({ id: 'sub_1', trial_end: null }) },
      invoices: { list: async (params) => (state.invoicePages ? state.invoicePages(params) : { data: state.invoices, has_more: false }) },
      checkout: { sessions: { list: async () => ({ data: state.sessions }) } },
    };
    restore = installStripeMock(function FakeStripe() { return fake; });
    const billing = requireFreshBilling('sk_test_fake');
    state.pro = price(billing.CONFIG.STRIPE_PRICE_ID, 'prod_pro', 1900);
    state.team = price(billing.CONFIG.STRIPE_PRICE_ID_TEAM_MONTHLY, 'prod_team', 2400);
    state.annual = price(billing.CONFIG.STRIPE_PRICE_ID_PRO_ANNUAL, 'prod_annual', 14900);
    state.prices = [state.pro, state.team, state.annual];
    billing.resetPublicPaidOrdersCache();
    return { billing, state, fake };
  }

  const session = (amount, extra = {}) => ({
    id: 'cs_live_1', mode: 'subscription', payment_status: 'paid', status: 'complete', amount_total: amount, currency: 'usd',
    created: now() - 15 * DAY, livemode: true, customer: 'cus_1', subscription: 'sub_1', customer_details: buyer, metadata: {}, ...extra,
  });
  const charge = (amount, createdAt, extra = {}) => ({
    id: 'ch_1', paid: true, status: 'succeeded', amount, currency: 'usd', created: createdAt, livemode: true, description: 'Payment',
    customer: { id: 'cus_1', email: buyer.email }, billing_details: buyer, metadata: {}, ...extra,
  });
  const invoice = (amount, createdAt, extra = {}) => ({
    id: `in_${amount}_${createdAt}`, amount_paid: amount, currency: 'usd', created: createdAt,
    status_transitions: { paid_at: createdAt }, parent: { subscription_details: { subscription: 'sub_1' } }, ...extra,
  });

  async function sell({ plan = 'pro', seats = 1, atCheckout, charged }) {
    const env = world();
    const { billing, state } = env;
    const paidAt = now() - (atCheckout ? 60 : DAY);
    const sale = session(atCheckout ? charged : 0);
    state.sessions = [sale];
    state.charges = [charge(charged, paidAt)];
    state.subscriptions = [{ id: 'sub_1', items: { data: [{ price: state[plan], quantity: seats }] } }];
    if (!atCheckout) state.invoices = [invoice(charged, paidAt), invoice(0, sale.created + 5)];
    await billing.handleWebhook(Buffer.from(JSON.stringify({ type: 'checkout.session.completed', livemode: true, data: { object: sale } })), '');
    return env;
  }

  const summaryOf = (billing, runtime = {}) => billing.getBillingSummaryLive({}, { listStripeCheckoutSessionDepthFn: async () => null, ...runtime });

  for (const [name, sale] of Object.entries({
    'a Team trial that converts': { plan: 'team', seats: 2, atCheckout: false, charged: 4800 },
    'a Pro trial that converts': { atCheckout: false, charged: 1900 },
    'Team paid at checkout': { plan: 'team', seats: 2, atCheckout: true, charged: 4800 },
    'Pro paid at checkout': { atCheckout: true, charged: 1900 },
  })) {
    test(`${name} is one order for the amount charged`, async () => {
      const { billing } = await sell(sale);
      const publicCount = await billing.countStripeVerifiedPaidOrdersLive();
      assert.deepEqual([publicCount.allTime, publicCount.basis], [1, 'stripe_reconciled']);
      const reconciled = await billing.listStripeReconciledRevenueEvents();
      assert.deepEqual(reconciled.map((entry) => entry.orderId), ['ch_1']);
      const summary = await summaryOf(billing);
      assert.deepEqual(summary.reconciliation, { status: 'ok', complete: true });
      assert.equal(summary.revenue.paidOrders, 1);
      assert.equal(summary.revenue.bookedRevenueCents, sale.charged);
      assert.equal(summary.revenue.external.paidOrders, 1);
      assert.deepEqual(summary.revenue.external.bookedRevenueByCurrency, { USD: sale.charged });
    });
  }

  test('a conversion still shows when the charge reconciliation times out', async () => {
    const { billing } = await sell({ atCheckout: false, charged: 1900 });
    const summary = await summaryOf(billing, { listStripeReconciledRevenueEventsFn: async () => { throw new Error('Operation timeout'); } });
    assert.deepEqual([summary.reconciliation.status, summary.reconciliation.complete], ['timeout', false]);
    assert.deepEqual([summary.revenue.paidOrders, summary.revenue.external.paidOrders, summary.revenue.bookedRevenueCents], [1, 1, 1900]);
  });

  test('a caller that gives up during the checkout listing gets no summary', async () => {
    const { billing } = world();
    const controller = new AbortController();
    await assert.rejects(billing.getBillingSummaryLive({}, {
      signal: controller.signal,
      listStripeReconciledRevenueEventsFn: async () => [],
      listStripeCheckoutSessionDepthFn: async () => null,
      listStripeCheckoutOrdersFn: async () => { controller.abort(); return []; },
    }), { code: 'collection_timeout' });
  });

  test('a converted trial is dated at its first payment, and only when the invoices reach back to it', async () => {
    const { billing, state } = world();
    const sale = session(0);
    state.sessions = [sale];
    const first = invoice(1900, sale.created + 14 * DAY);
    const renewal = invoice(1900, sale.created + 44 * DAY);
    state.invoices = [renewal, first, invoice(0, sale.created + 5)];
    const listed = await billing.listStripeCompletedCheckoutOrders();
    assert.deepEqual(listed.map((e) => [e.orderId, e.amountCents, e.currency, e.timestamp]),
      [['cs_live_1', 1900, 'USD', new Date(first.created * 1000).toISOString()]]);

    // An earlier invoice collected late is not the first payment.
    state.invoices = [first, invoice(4800, sale.created + 10 * DAY, { status_transitions: { paid_at: sale.created + 50 * DAY } })];
    assert.deepEqual((await billing.listStripeCompletedCheckoutOrders()).map((e) => [e.amountCents, e.timestamp]),
      [[1900, new Date(first.created * 1000).toISOString()]]);

    state.invoices = [invoice(0, sale.created + 5)];
    assert.equal((await billing.listStripeCompletedCheckoutOrders()).length, 0, 'a canceled trial is not a sale');

    state.invoicePages = async () => ({ data: [renewal], has_more: true });
    const truncated = await billing.listStripeCompletedCheckoutOrders({ maxPages: 1 });
    assert.deepEqual([truncated.length, truncated.reconciliation.status], [0, 'partial']);
  });

  test('an owner or test-mode conversion is left out of the public count and external revenue', async () => {
    const { billing, state } = await sell({ atCheckout: false, charged: 1900 });
    process.env.THUMBGATE_OWNER_EMAILS = buyer.email;
    assert.equal((await billing.countStripeVerifiedPaidOrdersLive()).allTime, 0);
    assert.equal((await summaryOf(billing)).revenue.external.paidOrders, 0);
    delete process.env.THUMBGATE_OWNER_EMAILS;
    state.sessions = [{ ...state.sessions[0], livemode: false }];
    billing.resetPublicPaidOrdersCache();
    const listed = await billing.listStripeCompletedCheckoutOrders();
    assert.equal(billing.countStripeVerifiedPaidOrders({ entries: [...listed] }).allTime, 0);
  });

  test('a failed invoice read never lowers a public count already read', async () => {
    const { billing } = world();
    const row = (id, extra = {}) => ({ provider: 'stripe', event: 'stripe_checkout_session_paid', status: 'paid', orderId: id,
      customerId: `cus_${id}`, customerEmail: buyer.email, livemode: true, timestamp: new Date().toISOString(), amountCents: 1900, amountKnown: true, currency: 'USD', ...extra });
    const listing = (status, rows) => async () => Object.defineProperty(rows, 'reconciliation', { value: { status } });
    for (const [label, extra] of [['complete', []], ['partial', [row('cs_noemail', { customerEmail: null })]]]) {
      billing.resetPublicPaidOrdersCache();
      const start = Date.now();
      const good = await billing.countStripeVerifiedPaidOrdersLive({ now: start, reconcile: listing('ok', [row('cs_a'), row('cs_b'), ...extra]) });
      assert.deepEqual([good.allTime, good.basis], [2, label === 'complete' ? 'stripe_reconciled' : 'stripe_partial']);
      const later = await billing.countStripeVerifiedPaidOrdersLive({ now: start + 11 * 60 * 1000, reconcile: listing('partial', [row('cs_a')]) });
      assert.equal(later.allTime, 2, label);
    }
  });

  test('two checkouts with two charges stay two orders, and a later charge stays separate', () => {
    const { billing } = world();
    const at = (days) => new Date((now() - days * DAY) * 1000).toISOString();
    const checkout = (id, days) => ({ provider: 'stripe', event: 'stripe_checkout_completed', status: 'paid', orderId: id, customerId: 'cus_1',
      timestamp: at(days), amountCents: 1900, amountKnown: true, currency: 'USD', attribution: { source: 'reddit', campaign: 'launch' } });
    const charged = (id, days) => billing._buildStripeReconciledRevenueEvent(charge(1900, now() - days * DAY, { id }));
    const paired = billing._mergeRevenueEvents([checkout('cs_1', 1), checkout('cs_2', 1)], [charged('ch_a', 1), charged('ch_b', 1)]);
    assert.deepEqual(paired.map((e) => [e.orderId, e.metadata.chargeId, e.attribution.source]),
      [['cs_1', 'ch_a', 'reddit'], ['cs_2', 'ch_b', 'reddit']]);
    assert.equal(billing._mergeRevenueEvents([checkout('cs_1', 31)], [charged('ch_renewal', 1)]).length, 2);
  });

  test('Team charges reconcile through the lookup-key price, and annual Pro through its own product', async () => {
    const { billing, state } = world();
    const paidAt = now() - 60;
    state.team = price('price_lookup_team', 'prod_team_new', 2400, { lookup_key: 'thumbgate_team_seat_24_monthly' });
    const annual = state.annual;
    state.prices = [state.pro, state.team, annual];
    state.charges = [charge(4800, paidAt), charge(14900, paidAt, { id: 'ch_2', customer: { id: 'cus_2' } })];
    state.subscriptions = [
      { id: 'sub_1', items: { data: [{ price: state.team, quantity: 2 }] } },
      { id: 'sub_2', items: { data: [{ price: annual, quantity: 1 }] } },
    ];
    const reconciled = await billing.listStripeReconciledRevenueEvents();
    assert.deepEqual(reconciled.map((e) => [e.orderId, e.metadata.productId]), [['ch_1', 'prod_team_new'], ['ch_2', 'prod_annual']]);
    assert.equal(reconciled.reconciliation.complete, true, 'a stale configured Team id is fine when the lookup key resolves');

    // A lookup-key price past the first page is asked for by key, as checkout does.
    state.prices = [state.pro, annual];
    state.pastFirstPage = [state.team];
    const paged = await billing.listStripeReconciledRevenueEvents();
    assert.deepEqual(paged.map((e) => e.orderId), ['ch_1', 'ch_2']);
    assert.equal(paged.reconciliation.complete, true);

    state.pastFirstPage = [];
    const without = await billing.listStripeReconciledRevenueEvents();
    assert.deepEqual([without.reconciliation.status, without.reconciliation.complete], ['partial', false]);
    assert.deepEqual(without.map((e) => e.orderId), ['ch_2'], 'Pro still reconciles when the Team price cannot be read');
  });
});
