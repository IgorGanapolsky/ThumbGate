'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const pricingHtml = fs.readFileSync(path.resolve(__dirname, '../public/pricing.html'), 'utf8');

test('pricing telemetry attributes Pro clicks to the configured canonical price', () => {
  assert.match(pricingHtml, /pricing_cta_click/);
  assert.match(pricingHtml, /Number\(value \|\| 0\)/);
  assert.match(pricingHtml, /data-plan-id="pro"/);
  assert.match(pricingHtml, /data-value="__PRO_PRICE_DOLLARS__"/);
  assert.match(pricingHtml, /data-cta-id="pricing_pro_checkout"/);
  assert.match(pricingHtml, /data-primary-checkout>[\s\S]*?href="\/checkout\/pro"[^>]*data-revenue-cta/);
});

test('pricing preserves free installation and truthful self-serve Pro boundaries', () => {
  assert.match(pricingHtml, /href="\/install"/);
  assert.match(pricingHtml, /keeps every learned rule active and adds recall, lesson search and exports/);
  assert.match(pricingHtml, /__PRO_PRICE_LABEL__/);
  assert.match(pricingHtml, /SSO.*not generally available/);
  assert.doesNotMatch(pricingHtml, /\$499|Setup Sprint|diagnostic-pay|workflow-sprint|48h turnaround/);
  assert.doesNotMatch(pricingHtml, /80%|120\+|Most Popular|universal savings/i);
  for (const match of pricingHtml.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) JSON.parse(match[1]);
});


test('pricing preserves proof links and rejects unsupported claims', () => {
  assert.match(pricingHtml, /href="https:\/\/github\.com\/IgorGanapolsky\/ThumbGate\/blob\/main\/docs\/VERIFICATION_EVIDENCE\.md"/);
  assert.doesNotMatch(pricingHtml, /\$1,500|\$3,000|\$10,000|\$15,000|\$15k\+ loaded|Never reliable/);
  assert.doesNotMatch(pricingHtml, /IrashTech|blank to growth/i);
});


test('pricing preserves private first-party page views and Pro checkout clicks', () => {
  assert.match(pricingHtml, /\/v1\/telemetry\/ping/);
  assert.doesNotMatch(pricingHtml, /\/v1\/telemetry\/event/);
  assert.match(pricingHtml, /sendFirstPartyTelemetry\('pricing_page_view'/);
  assert.match(pricingHtml, /sendFirstPartyTelemetry\('cta_click', props\)/);
  assert.match(pricingHtml, /sendFirstPartyTelemetry\('checkout_start', props\)/);
  assert.match(pricingHtml, /\^\\\/checkout\\\/pro\(\\\?\|\$\)\/\.test\(link\.getAttribute\('href'\)/);
  assert.match(pricingHtml, /link.dataset.value \|\| '0'/);
  assert.match(pricingHtml, /navigator.globalPrivacyControl === true/);
  assert.match(pricingHtml, /navigator.doNotTrack === '1'/);
  assert.match(pricingHtml, /window.doNotTrack === '1'/);
  assert.match(pricingHtml, /if \(privacySignalOptOut\(\)\) return;/);
});

test('pricing stage picker routes each stage to one next step and records the pick', () => {
  assert.match(pricingHtml, /id="stage-picker"/);
  assert.match(pricingHtml, /Where are you right now\?/);
  for (const stage of ['exploring', 'broke_once', 'repeats_mistakes', 'team_rollout']) {
    assert.match(pricingHtml, new RegExp(`data-stage="${stage}"`));
    assert.match(pricingHtml, new RegExp(`data-stage-answer="${stage}"`));
  }
  assert.match(pricingHtml, /data-stage-answer="repeats_mistakes"[\s\S]*?href="\/checkout\/pro"[^>]*data-cta-id="pricing_stage_repeats_pro"/);
  assert.match(pricingHtml, /data-stage-answer="team_rollout"[\s\S]*?href="#team-seats"[^>]*data-cta-id="pricing_stage_team_seats"/);
  assert.match(pricingHtml, /sendFirstPartyTelemetry\('stage_picked'/);
  assert.match(pricingHtml, /if \(!record \|\| privacySignalOptOut\(\)\) return;/);
});

test('pricing keeps CLI attribution on pings and checkout links so the funnel counts the click', () => {
  assert.match(pricingHtml, /function visitAttribution\(\)/);
  assert.match(pricingHtml, /source: attr\.utmSource \|\| 'pricing'/);
  assert.match(pricingHtml, /function withAttribution\(href\)/);
  const { sanitizeTelemetryPayload } = require('../scripts/telemetry-analytics');
  const { summarizeActivationFunnel } = require('../scripts/activation-tracker');
  const body = { event: 'checkout_start', page: '/pricing', source: 'cli', utmSource: 'cli', utmMedium: 'cli', utmCampaign: 'pro_education', props: { ctaId: 'pricing_pro_checkout' } };
  const entry = sanitizeTelemetryPayload(body, {});
  assert.equal(entry.utmSource, 'cli');
  assert.equal(summarizeActivationFunnel([entry]).cliCheckoutClicks, 1);
  const organic = sanitizeTelemetryPayload({ event: 'checkout_start', page: '/pricing', source: 'pricing', props: {} }, {});
  assert.equal(summarizeActivationFunnel([organic]).cliCheckoutClicks, 0);
});

test('pricing Team seat form sends checkout_start on a valid submit and shows seats x $24 before checkout', () => {
  assert.match(pricingHtml, /data-team-seats-form/);
  assert.match(pricingHtml, /form\.addEventListener\('submit'[\s\S]*?checkout_start/);
  assert.match(pricingHtml, /id="team-seat-total"/);
  assert.match(pricingHtml, /\(n \* 24\)/);
  assert.doesNotMatch(pricingHtml, /shared guardrails/i);
});

test('pricing Team seat form defaults to five seats, requires a quantity and clears the sticky nav', () => {
  assert.match(pricingHtml, /name="seat_count" type="number" min="5" max="100" value="5" required/);
  assert.match(pricingHtml, /5 seats: \$120\/month after the trial, \$0 today/);
  assert.match(pricingHtml, /#team-seats \{ scroll-margin-top:92px; \}/);
});

test('Team seat selection preserves the campaign and quotes only valid quantities', () => {
  const script = [...pricingHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .find(([, body]) => body.includes('[data-team-seats-form]'))[1];
  const location = new URL('https://thumbgate.ai/pricing?seat_count=8&utm_source=cli&utm_medium=cli&customer_email=private#team-seats');
  const listeners = {};
  const listen = (name, fn) => { listeners[name] = fn; };
  const input = {
    min: '5', max: '100', value: '5', addEventListener: listen,
    get valueAsNumber() { return Number(this.value); },
    get validity() {
      const n = this.valueAsNumber;
      return { valid: Number.isInteger(n) && n >= this.min && n <= this.max };
    },
  };
  const total = {}, status = {}, copy = { addEventListener: listen }, checkout = { dataset: {} };
  const controls = {
    '#team-seat-count': input, '#team-seat-total': total, '[data-team-copy-quote]': copy,
    '#team-copy-status': status, 'button[type="submit"]': checkout,
  };
  const form = {
    action: '/checkout/pro', addEventListener: listen, querySelector: selector => controls[selector],
  };
  const document = {
    querySelector: selector => selector === '[data-team-seats-form]' ? form : null,
    querySelectorAll: () => [], getElementById: () => null,
  };
  const history = { replaceState: (_, __, url) => { location.href = url.href; } };
  const window = { location, history, addEventListener: listen };
  vm.runInNewContext(script, { document, window, navigator: { doNotTrack: '1' }, URL, URLSearchParams });
  assert.match(total.textContent, /8 seats: \$192\/month/);
  for (const invalid of ['4', '', '5.5', '101']) {
    input.value = invalid;
    listeners.input();
    assert.equal(copy.disabled, true);
    assert.equal(checkout.disabled, true);
    assert.match(total.textContent, /5 to 100/);
  }
  input.value = '100';
  listeners.input();
  assert.equal(checkout.disabled, false);
  assert.equal(checkout.dataset.value, '2400');
  assert.equal(location.searchParams.get('seat_count'), '100');
  assert.equal(location.hash, '#team-seats');
  listeners.click(); // No browser clipboard. The fallback displays the quote inline.
  assert.match(status.textContent, /100 seats x \$24\/user\/month = \$2400\/month after a 14-day free trial \(card required/);
  assert.match(status.textContent, /checkout\/pro\?plan_id=team&seat_count=100$/);
  const formData = new URLSearchParams('plan_id=team&seat_count=100');
  listeners.formdata({ formData });
  assert.equal(formData.toString(), 'plan_id=team&seat_count=100&utm_source=cli&utm_medium=cli');
});

test('site-wide direct checkout leaves a trusted Team click on the seat confirmation path', () => {
  const script = fs.readFileSync(path.resolve(__dirname, '../public/js/site-funnel.js'), 'utf8');
  const location = new URL('https://thumbgate.ai/pricing');
  const handlers = {};
  const document = { addEventListener: (event, fn) => (handlers[event] ||= []).push(fn) };
  const captures = [];
  const context = {
    document, location, URL, URLSearchParams, Blob, addEventListener: () => {},
    navigator: { sendBeacon: () => true }, fetch: () => assert.fail('unexpected checkout request'),
    tgPostHogCapture: (name, props) => captures.push({ name, props }),
  };
  context.window = context;
  vm.runInNewContext(script, context);
  const link = {
    closest: () => link, hasAttribute: () => false,
    getAttribute: key => key === 'href' ? '/checkout/pro?plan_id=team&seat_count=7' : null,
  };
  handlers.pointerdown.forEach(fn => fn({ isTrusted: true }));
  handlers.click.forEach(fn => fn({
    target: link, button: 0, isTrusted: true, preventDefault: () => assert.fail('intercepted Team link'),
  }));
  const { props } = captures.find(event => event.name === 'checkout_cta_clicked');
  assert.equal(props.plan_id, 'team');
  assert.equal(props.billing_cycle, 'monthly');
});
