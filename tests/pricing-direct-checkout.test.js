'use strict';

// Issue #6329 items 4-6: Pro card above the Free card, one click from Get Pro to Stripe
// (human gate unchanged), and the stated refund policy next to the Pro button.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const pricing = fs.readFileSync(path.join(root, 'public', 'pricing.html'), 'utf8');
const scriptMatch = pricing.match(/<script id="pricing-direct-checkout">([\s\S]*?)<\/script>/);
const script = scriptMatch ? scriptMatch[1] : '';

test('pricing page shows the Pro card before the Free card', () => {
  const pro = pricing.indexOf('id="enterprise-gate"');
  const free = pricing.indexOf('id="free-card"');
  assert.ok(pro !== -1 && free !== -1);
  assert.ok(pro < free, 'Pro card must come first');
});

test('refund and cancel line sits between the Get Pro button and the yearly option', () => {
  const button = pricing.indexOf('data-cta-id="pricing_pro_checkout"');
  const line = pricing.indexOf('$0 today. No card needed to start — add one by day 14 to keep Pro, or the trial ends and you pay nothing. Full refund within 7 days of your first charge after that.');
  const yearly = pricing.indexOf('id="pro-annual"');
  assert.ok(button !== -1 && line > button && line < yearly);
  // Same policy the pro-charge facts block already states.
  assert.match(pricing, /a full refund within 7 days of your first charge/);
});

test('pricing page carries the direct-checkout script and never inlines a Stripe URL', () => {
  assert.ok(script.includes('/v1/checkout/click-token'), 'inline script present');
  assert.ok(!/buy\.stripe\.com|checkout\.stripe\.com/.test(pricing), 'bot-guard contract: no Stripe URL in static HTML');
});

function harness({ tokenOk = true, page = {}, emailValue } = {}) {
  const calls = { fetch: [], submitted: null, assigned: null };
  function makeEl(tag) {
    const el = { tag, children: [], attrs: {}, appendChild(c) { this.children.push(c); } };
    if (tag === 'form') el.submit = function () { calls.submitted = el; };
    return el;
  }
  const link = {
    attrs: { 'data-plan-id': 'pro', href: '/checkout/pro', 'data-cta-id': 'pricing_pro_checkout', 'data-cta-placement': 'offers' },
    href: 'https://thumbgate.ai/checkout/pro',
    getAttribute(k) { return Object.hasOwn(this.attrs, k) ? this.attrs[k] : null; },
    setAttribute(k, v) { this.attrs[k] = v; },
    removeAttribute(k) { delete this.attrs[k]; },
  };
  let handler;
  const doc = {
    addEventListener(type, fn) { if (type === 'click') handler = fn; },
    createElement: makeEl,
    body: makeEl('body'),
    referrer: page.referrer || '',
  };
  if (emailValue !== undefined) {
    doc.getElementById = (id) => (id === 'pricing-checkout-email' ? { value: emailValue } : null);
  }
  const ctx = {
    document: doc,
    location: { href: 'https://thumbgate.ai/pricing', origin: 'https://thumbgate.ai', pathname: '/pricing', assign(u) { calls.assigned = u; } },
    fetch(url, opts) {
      calls.fetch.push({ url, opts });
      return Promise.resolve(tokenOk
        ? { ok: true, json: () => Promise.resolve({ token: 'tok123' }) }
        : { ok: false, json: () => Promise.resolve({}) });
    },
    URL,
    navigator: page.navigator,
    performance: page.navigator && { now: () => 1500 },
    module: { exports: {} },
  };
  vm.runInNewContext(script.replace("typeof window !== 'undefined' ? window : globalThis", 'ctx'), { ...ctx, ctx });
  const event = (over = {}) => ({
    isTrusted: true, button: 0, defaultPrevented: false, prevented: false,
    target: { closest: () => link },
    preventDefault() { this.prevented = true; },
    ...over,
  });
  return { handler, calls, link, event };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));

test('a trusted click fetches a click token and POSTs it to /go/pro-direct', async () => {
  const { handler, calls, event } = harness();
  const ev = event();
  handler(ev);
  await tick(); await tick(); await tick();
  assert.equal(ev.prevented, true);
  assert.equal(calls.fetch[0].url, '/v1/checkout/click-token');
  assert.equal(JSON.parse(calls.fetch[0].opts.body).buttonId, 'pro_checkout_direct_stripe');
  const form = calls.submitted;
  assert.ok(form, 'form submitted');
  assert.equal(form.method, 'POST');
  assert.equal(form.action, '/go/pro-direct');
  const fields = Object.fromEntries(form.children.map((i) => [i.name, i.value]));
  assert.equal(fields.click_token, 'tok123');
  assert.equal(fields.cta_id, 'pricing_pro_checkout');
  assert.equal(fields.utm_medium, 'pricing_page');
  assert.equal(fields.utm_campaign, 'pro_upgrade');
});

test('the token request says how the click was made, nothing more for a do-not-track visitor, and never blocks', async () => {
  const sent = async (page) => {
    const { handler, calls, event } = harness({ page });
    handler(event());
    await tick(); await tick(); await tick();
    assert.ok(calls.submitted, 'the buyer goes on to Stripe');
    return JSON.parse(calls.fetch[0].opts.body).visit;
  };
  assert.deepEqual(await sent({ navigator: { webdriver: false }, referrer: 'https://thumbgate.ai/' }), { automated: false, fromSite: true, seconds: 1.5 });
  assert.deepEqual(await sent({ navigator: { webdriver: true }, referrer: 'https://example.com/x' }), { automated: true, fromSite: false, seconds: 1.5 });
  assert.deepEqual(await sent({ navigator: { webdriver: false, globalPrivacyControl: true } }), { optOut: true });
  assert.deepEqual(await sent({ navigator: { webdriver: false, doNotTrack: '1' } }), { optOut: true });
  assert.equal(await sent({}), undefined);
});

test('the yearly link posts to /go/pro-annual', async () => {
  const { handler, calls, link, event } = harness();
  link.attrs['data-plan-id'] = 'pro_annual';
  link.attrs.href = '/checkout/pro?billing_cycle=annual';
  link.href = 'https://thumbgate.ai/checkout/pro?billing_cycle=annual';
  handler(event());
  await tick(); await tick(); await tick();
  assert.equal(calls.submitted.action, '/go/pro-annual');
});

test('untrusted, modified and non-Pro clicks are left alone', () => {
  const { handler, calls, link, event } = harness();
  for (const over of [{ isTrusted: false }, { metaKey: true }, { button: 1 }]) {
    const ev = event(over);
    handler(ev);
    assert.equal(ev.prevented, false);
  }
  link.attrs['data-plan-id'] = 'team';
  const ev = event();
  handler(ev);
  assert.equal(ev.prevented, false);
  assert.equal(calls.fetch.length, 0);
});

test('a refused token falls back to the confirm page', async () => {
  const { handler, calls, event } = harness({ tokenOk: false });
  handler(event());
  await tick(); await tick(); await tick();
  assert.equal(calls.submitted, null);
  assert.equal(calls.assigned, 'https://thumbgate.ai/checkout/pro');
});

// Optional email on the Pro card (Igor, Dec 23 2026: optional, no hurdle before paying).
test('the Pro card offers an optional email field, labeled optional, with its use stated', () => {
  assert.match(pricing, /<input[^>]*id="pricing-checkout-email"[^>]*type="email"|<input[^>]*type="email"[^>]*id="pricing-checkout-email"/);
  assert.ok(!/id="pricing-checkout-email"[^>]*required/.test(pricing), 'email must never be required');
  assert.match(pricing, /Email for your receipt and Pro key <span>\(optional\)<\/span>/);
  assert.match(pricing, /Leave it blank to type it on Stripe instead\./);
  assert.match(pricing, /We don't add it to any list\./);
  const field = pricing.indexOf('id="pricing-checkout-email"');
  const button = pricing.indexOf('data-cta-id="pricing_pro_checkout"');
  assert.ok(field !== -1 && field < button, 'field sits above the card button');
});

async function submittedFields(emailValue) {
  const { handler, calls, event } = harness({ emailValue });
  handler(event());
  await tick(); await tick(); await tick();
  assert.ok(calls.submitted, 'the click still goes straight to checkout');
  return Object.fromEntries(calls.submitted.children.map((i) => [i.name, i.value]));
}

test('a filled email rides along to /go/pro-direct, trimmed and lowercased', async () => {
  const fields = await submittedFields('  Buyer@Example.com ');
  assert.equal(fields.customer_email, 'buyer@example.com');
  assert.equal(fields.click_token, 'tok123');
});

test('a blank or malformed email changes nothing: checkout opens with no email', async () => {
  for (const value of ['', '   ', 'not-an-email', 'a@b', 'x y@z.com']) {
    const fields = await submittedFields(value);
    assert.equal(fields.customer_email, '', `value ${JSON.stringify(value)} must be dropped`);
  }
  const noField = await submittedFields(undefined);
  assert.equal(noField.customer_email, '');
});
