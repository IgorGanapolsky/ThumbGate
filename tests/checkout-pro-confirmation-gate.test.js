'use strict';
// These assertions describe the default 14-day trial offer; an inherited THUMBGATE_PRO_TRIAL=0 kill switch would render the pay-now copy.
delete process.env.THUMBGATE_PRO_TRIAL;

/**
 * Test: GET /checkout/pro with a real-browser User-Agent and no confirm=1
 * must NOT create a live Stripe session — it must render the price-labeled
 * interstitial first. This closes the observed 0/50 completion rate where
 * buyers were 302'd cold to checkout.stripe.com with no context and bailed.
 *
 * Confirmed checkout requires ?confirm=1 plus a valid buyer email before it
 * can create a session. The single field keeps the path short and makes the
 * resulting session attributable and recoverable.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'checkout-confirm-gate-'));
const savedEnv = {};
const ENV = {
  _TEST_API_KEYS_PATH: path.join(tmpRoot, 'api-keys.json'),
  _TEST_FUNNEL_LEDGER_PATH: path.join(tmpRoot, 'funnel-events.jsonl'),
  _TEST_REVENUE_LEDGER_PATH: path.join(tmpRoot, 'revenue-events.jsonl'),
  _TEST_LOCAL_CHECKOUT_SESSIONS_PATH: path.join(tmpRoot, 'local-checkout-sessions.json'),
  THUMBGATE_FEEDBACK_DIR: path.join(tmpRoot, 'feedback'),
  THUMBGATE_API_KEY: 'test-api-key-for-confirm-gate',
  THUMBGATE_SPRINT_DIAGNOSTIC_CHECKOUT_URL: 'https://buy.stripe.com/test-diagnostic',
  THUMBGATE_WORKFLOW_SPRINT_CHECKOUT_URL: 'https://buy.stripe.com/test-sprint',
  STRIPE_SECRET_KEY: '',
  STRIPE_PRICE_ID: '',
};
for (const [k, v] of Object.entries(ENV)) {
  savedEnv[k] = process.env[k];
  process.env[k] = v;
}
fs.mkdirSync(ENV.THUMBGATE_FEEDBACK_DIR, { recursive: true });

const { startServer } = require('../src/api/server');

const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) Version/17.0 Safari/605.1.15';
const BROWSER_ACCEPT =
  'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';

let handle;
let origin = '';

function readTelemetry() {
  const p = path.join(ENV.THUMBGATE_FEEDBACK_DIR, 'telemetry-pings.jsonl');
  try {
    return fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

function clearTelemetry() {
  try { fs.unlinkSync(path.join(ENV.THUMBGATE_FEEDBACK_DIR, 'telemetry-pings.jsonl')); } catch {}
}

describe('/checkout/pro confirmation gate (closes 0/50 conversion leak)', () => {
  before(async () => {
    handle = await startServer({ port: 0, host: '127.0.0.1' });
    origin = `http://127.0.0.1:${handle.port}`;
  });

  after(async () => {
    if (handle) handle.server.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('a Team link keeps the Team plan, seat count and trial through the confirmation page', async () => {
    const res = await fetch(`${origin}/checkout/pro?plan_id=team&seat_count=4`, {
      redirect: 'manual',
      headers: { 'user-agent': BROWSER_UA, accept: BROWSER_ACCEPT },
    });
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.match(body, /Start ThumbGate Team, 14-day free trial/);
    assert.match(body, /\$96/);
    assert.match(body, /name="plan_id" value="team"/);
    assert.match(body, /name="seat_count" value="4"/);
    assert.doesNotMatch(body, /Start 14-day free trial, then \$19\/mo/);
    assert.doesNotMatch(body, /Pay \$19\/mo with Stripe/);
    assert.match(body, /No card needed today/);
    assert.match(body, /no card until day 14/);
    assert.doesNotMatch(body, /asks for your email and card/);
    assert.doesNotMatch(body, /Your Pro key appears/);
  });

  it('real-browser GET without confirm renders the email-backed intent form', async () => {
    clearTelemetry();
    const res = await fetch(`${origin}/checkout/pro`, {
      redirect: 'manual',
      headers: { 'user-agent': BROWSER_UA, accept: BROWSER_ACCEPT },
    });
    assert.equal(res.status, 200, 'real-browser bare GET should render the intent form');
    const body = await res.text();
    // One button straight to Stripe: no email form, upsells or internal wording (2026-12-02 roast).
    assert.doesNotMatch(body, /action="\/checkout\/pro" method="POST"/);
    assert.match(body, /\/go\/pro-direct/);
    assert.match(body, /Start 14-day free trial, then \$19\/mo/);
    // AGENT-3818: what Pro adds, in the plugin's own words (Igor approved this sentence on 2026-12-11).
    assert.match(body, /Free keeps 3 learned checks active\. Pro keeps all of them active in Claude Code, plus recall and search of every lesson\./);
    assert.doesNotMatch(body, /Every learned rule stays active \(free keeps 3\)/);
    assert.doesNotMatch(body, /playbook-999|bundle-49|Email a receipt|attributable buyer intent/);
    assert.doesNotMatch(body, /\$149\/yr/);
    // Same promise as /terms and the pricing block: a full refund on request within 7 days, no conditions.
    assert.match(body, /Cancel anytime\. Not for you\? Ask, and we refund your first payment within 7 days of the first charge, no conditions/);
    assert.match(body, /<img src="\/assets\/brand\/thumbgate-mark-inline-v3\.svg"/, 'the confirmation page shows the real ThumbGate mark');
    assert.match(body, /href="\/checkout\/pro\?plan_id=team/);
    assert.doesNotMatch(body, /bot-deflects/);
    assert.doesNotMatch(body, /buy\.stripe\.com\//);
    assert.match(body, /<form action="\/go\/pro-direct" method="POST"[^>]*data-i="pro_checkout_direct_stripe"/);
    // The checkout page uses the site's own button color (the green primary button on thumbgate.ai), not the old cyan.
    assert.match(body, /button\.primary,[^{]*\{[^}]*background:var\(--green\)/);
    assert.match(body, /\/assets\/brand\/thumbgate-mark-inline-v3\.svg/);
    assert.match(body, /guardForm\(directForm,/);
    assert.doesNotMatch(body, /<form action="https:\/\/buy\.stripe\.com\//);
  });

  it('real-browser GET WITH ?confirm=1 but no email stays on the intent form', async () => {
    clearTelemetry();
    const res = await fetch(`${origin}/checkout/pro?confirm=1`, {
      redirect: 'manual',
      headers: { 'user-agent': BROWSER_UA, accept: BROWSER_ACCEPT },
    });
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.match(body, /data-i="pro_checkout_direct_stripe"/);

    const events = readTelemetry();
    assert.ok(
      events.some((e) => e.eventType === 'checkout_interstitial_view' && e.reasonCode === 'missing_customer_email'),
      'missing email should remain on the attributable intent form',
    );
    assert.equal(events.filter((e) => e.eventType === 'checkout_bootstrap').length, 0);
  });

  it('real-browser GET WITH ?confirm=1 and email still only shows the page (no session on a GET)', async () => {
    clearTelemetry();
    const res = await fetch(`${origin}/checkout/pro?confirm=1&customer_email=buyer%40example.com`, {
      redirect: 'manual',
      headers: { 'user-agent': BROWSER_UA, accept: BROWSER_ACCEPT },
    });
    assert.equal(res.status, 200, 'a GET must never confirm checkout');
    assert.equal(res.headers.get('location'), null);

    const events = readTelemetry();
    assert.equal(
      events.filter((e) => e.eventType === 'checkout_bootstrap').length,
      0,
      'a GET must not reach the bootstrap path',
    );
  });

  it('real-browser form POST with email and a click token creates an attributable checkout', async () => {
    clearTelemetry();
    const tokenRes = await fetch(`${origin}/v1/checkout/click-token`, {
      method: 'POST',
      headers: { 'user-agent': BROWSER_UA, accept: '*/*', 'content-type': 'application/json', origin },
      body: JSON.stringify({ buttonId: 'pro_checkout_confirmed', landingPage: '/pricing' }),
    });
    const { token } = await tokenRes.json();
    const res = await fetch(`${origin}/checkout/pro`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'user-agent': BROWSER_UA,
        accept: BROWSER_ACCEPT,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        confirm: '1',
        click_token: token,
        customer_email: 'buyer@example.com',
        utm_source: 'intent_form',
        cta_id: 'pro_checkout_confirmed',
      }),
    });
    assert.ok(res.status >= 300 && res.status < 400, `confirmed form must redirect, got ${res.status}`);
    const events = readTelemetry();
    const bootstrap = events.find((e) => e.eventType === 'checkout_bootstrap');
    assert.ok(bootstrap, 'form POST should reach checkout bootstrap');
    assert.equal(bootstrap.utmSource, 'intent_form');
    assert.equal(bootstrap.ctaId, 'pro_checkout_confirmed');
  });

  it('rejects non-form POST bodies before checkout evaluation', async () => {
    const res = await fetch(`${origin}/checkout/pro`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'user-agent': BROWSER_UA,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ confirm: '1', customer_email: 'buyer@example.com' }),
    });
    assert.equal(res.status, 415);
  });

  it('Googlebot still gets the interstitial (no regression on bot path)', async () => {
    const res = await fetch(`${origin}/checkout/pro`, {
      redirect: 'manual',
      headers: {
        'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
        accept: 'text/html,*/*',
      },
    });
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.match(body, /Start ThumbGate Pro/);
  });

  it('Googlebot confirm=1 without email records missing email and stays on interstitial', async () => {
    clearTelemetry();
    const res = await fetch(`${origin}/checkout/pro?confirm=1`, {
      redirect: 'manual',
      headers: {
        'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
        accept: 'text/html,*/*',
      },
    });
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.match(body, /Start ThumbGate Pro/);

    const events = readTelemetry();
    const interstitial = events.find((e) => e.eventType === 'checkout_bot_deflected');
    assert.ok(interstitial, 'bot confirm=1 without email must emit a deflection event');
    assert.equal(interstitial.reasonCode, 'missing_customer_email');
    assert.equal(interstitial.isBot, 'true');
  });

  it('Googlebot confirm=1 with invalid email records invalid email and stays on interstitial', async () => {
    clearTelemetry();
    const res = await fetch(`${origin}/checkout/pro?confirm=1&customer_email=not-an-email`, {
      redirect: 'manual',
      headers: {
        'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
        accept: 'text/html,*/*',
      },
    });
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.match(body, /Start ThumbGate Pro/);

    const events = readTelemetry();
    const interstitial = events.find((e) => e.eventType === 'checkout_bot_deflected');
    assert.ok(interstitial, 'bot confirm=1 with invalid email must emit a deflection event');
    assert.equal(interstitial.reasonCode, 'invalid_customer_email');
    assert.equal(interstitial.isBot, 'true');
  });

  it('retires /go/playbook-999, /go/playbook-10 and /go/bundle-49 with 410 and a /pricing pointer', async () => {
    const http = require('node:http');
    const getRaw = (urlPath, headers) =>
      new Promise((resolve, reject) => {
        http
          .get(`${origin}${urlPath}`, { headers }, (res) => {
            res.resume();
            resolve({ status: res.statusCode, location: res.headers.location || '' });
          })
          .on('error', reject);
      });
    const navHeaders = {
      'user-agent': BROWSER_UA,
      accept: BROWSER_ACCEPT,
      'sec-fetch-mode': 'navigate',
      'sec-fetch-site': 'same-origin',
      'sec-fetch-dest': 'document',
      referer: `${origin}/checkout/pro`,
    };
    // Off-menu one-time offers are not on /pricing; their Stripe links are deactivated.
    for (const slug of ['playbook-999', 'playbook-10', 'bundle-49', 'Playbook-999']) {
      const res = await getRaw(`/go/${slug}`, navHeaders);
      assert.equal(res.status, 410, `/go/${slug} must be retired`);
      assert.equal(res.location, '');
    }
    const probeRes = await getRaw('/go/bundle-49', { 'user-agent': BROWSER_UA, accept: BROWSER_ACCEPT });
    assert.equal(probeRes.status, 410);
  });
});

// Conversion: the Pay button comes right after the Pro description, with the reassurance line under it,
// and the monthly/annual switch moves below the button so it no longer competes above the CTA.
describe('/checkout/pro conversion layout', () => {
  const { __test__: { renderCheckoutIntentPage } } = require('../src/api/server');
  const render = (query) => renderCheckoutIntentPage('', new URL('https://thumbgate.ai/checkout/pro' + query));

  it('puts the Pay button above the billing switch and shows reassurance under it (monthly and annual)', () => {
    for (const [query, label, action] of [['', 'Start 14-day free trial, then $19/mo', '/go/pro-direct'], ['?billing_cycle=annual', 'Start 14-day free trial, then $149/yr', '/go/pro-annual']]) {
      const html = render(query);
      const cta = html.indexOf('id="checkout-cta"');
      const blurb = html.indexOf('Pro keeps all of them active').toString() && html.search(/<p>(Free keeps 3 learned checks active|Every learned rule stays active)/);
      const reassure = html.indexOf('class="cta-reassure"');
      const cycleSwitch = html.indexOf('Switch to $');
      assert.ok(cta > 0 && reassure > cta && cycleSwitch > reassure, query);
      assert.ok(blurb > 0 && blurb < cta, 'description stays above the button');
      assert.match(html, new RegExp(`action="${action}"`));
      assert.ok(html.includes(label));
      assert.match(html, /14 days free, \$0 today · No card needed to start · 7-day refund after · Instant Pro key/);
      const terms = query ? 'If you add a card, it is charged $149 on day 14, then $149 every year until you cancel' : 'If you add a card, it is charged $19 on day 14, then $19 every month until you cancel';
      assert.ok(html.includes(terms), 'first charge and renewal are stated before Stripe');
      assert.match(html, /To cancel, open <a href="\/portal"/, 'the page says where to cancel');
      assert.match(html, /No card needed today\. Add one by day 14 to keep Pro; without one the trial cancels automatically\./, 'a Pro trial starts with no card');
      assert.match(html, /Stripe asks for your email on the next page; no card until day 14\./);
      assert.doesNotMatch(html, /asks for your email and card/);
      assert.doesNotMatch(html, /local Pro trial/, 'the conflicting 7-day local trial note is gone');
      assert.match(html, /name="click_token" value=""/, 'bot-guard click token field stays');
      assert.match(html, /\/v1\/checkout\/click-token/, 'bot-guard token request stays');
    }
  });

  it('leaves the Team confirmation page unchanged (seat controls above the button, no Pro reassurance)', () => {
    const html = render('?plan_id=team&seat_count=3');
    assert.ok(html.indexOf('id="team-seat-count"') < html.indexOf('id="checkout-cta"'));
    assert.doesNotMatch(html, /class="cta-reassure"/);
    assert.doesNotMatch(html, /Switch to \$/);
    assert.doesNotMatch(html, /id="pro-trial-terms"/);
    assert.match(html, /no card until day 14/);
  });

  it('drops the trial terms when the Pro trial is switched off', () => {
    const prev = process.env.THUMBGATE_PRO_TRIAL;
    process.env.THUMBGATE_PRO_TRIAL = '0';
    try {
      assert.doesNotMatch(render(''), /id="pro-trial-terms"/);
    } finally {
      if (prev === undefined) delete process.env.THUMBGATE_PRO_TRIAL;
      else process.env.THUMBGATE_PRO_TRIAL = prev;
    }
  });
});

// Optional email on the confirm page (Igor, Dec 23 2026: optional, adds no hurdle before paying).
describe('/checkout/pro optional email', () => {
  const { __test__: { renderCheckoutIntentPage } } = require('../src/api/server');
  const render = (query, email = '') => renderCheckoutIntentPage(email, new URL('https://thumbgate.ai/checkout/pro' + query));

  it('shows a visible, optional email field inside the Pay form on Pro, Pro yearly and Team', () => {
    for (const query of ['', '?billing_cycle=annual', '?plan_id=team&seat_count=2']) {
      const html = render(query);
      const form = html.slice(html.indexOf('<form action="'), html.indexOf('</form>'));
      assert.match(form, /<input type="email" id="checkout-email" name="customer_email"/, query);
      assert.doesNotMatch(form, /id="checkout-email"[^>]*required/, 'email must never be required');
      assert.match(form, /\(optional\)/);
      assert.match(form, /Leave it blank to type it on Stripe instead\./);
      assert.match(form, /We don't add it to any list\./);
      assert.doesNotMatch(form, /type="hidden" name="customer_email"/, 'one customer_email field, not two');
      assert.ok(form.indexOf('id="checkout-email"') < form.indexOf('id="checkout-cta"'));
    }
  });

  it('never lets browser validation block the Pay click on a mistyped email', () => {
    assert.match(render(''), /<form action="\/go\/pro-direct" method="POST" class="direct" novalidate /);
  });

  it('prefills a valid known email and drops a malformed one', () => {
    assert.match(render('', 'Buyer@Example.com'), /id="checkout-email" name="customer_email"[^>]*value="buyer@example\.com"/);
    assert.match(render('', 'not-an-email'), /id="checkout-email" name="customer_email"[^>]*value=""/);
  });
});
