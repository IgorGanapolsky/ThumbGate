'use strict';

// Direct-to-Stripe Pro links and funnel events on public pages (2026-12-02 site roast).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { __test__: { injectSiteFunnelScript, isSiteFunnelSkippedPath: isSkippedPath } } = require('../src/api/server');

const SCRIPT = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'site-funnel.js'), 'utf8');

test('the funnel script is added once to public pages and never to checkout or owner pages', () => {
  const page = '<html><body><a href="/checkout/pro">Get Pro</a></body></html>';
  const once = injectSiteFunnelScript(page, { pathname: '/' });
  assert.match(once, /<script src="\/js\/site-funnel\.js" defer><\/script>\n<\/body>/);
  assert.equal(injectSiteFunnelScript(once, { pathname: '/' }), once, 'not added twice');
  for (const p of ['/checkout/pro', '/admin', '/admin/growth', '/dashboard', '/success', '/v1/metrics/real']) {
    assert.equal(isSkippedPath(p), true, p);
    assert.equal(injectSiteFunnelScript(page, { pathname: p }), page, p);
  }
  for (const p of ['/', '/pricing', '/learn/claude-code-deleted-my-files', '/install', '/dashboarding-guide']) {
    assert.equal(isSkippedPath(p), false, p);
  }
});

test('a local npm install without the funnel script never links it (no strict-MIME console error, #5648)', () => {
  const page = '<html><body><a href="/checkout/pro">Get Pro</a></body></html>';
  assert.equal(injectSiteFunnelScript(page, { pathname: '/lessons', scriptAvailable: false }), page);
  assert.match(injectSiteFunnelScript(page, { pathname: '/lessons', scriptAvailable: true }), /site-funnel\.js/);
});

test('Get Pro posts to the direct Stripe route with a click token, and falls back to the link', () => {
  assert.match(SCRIPT, /\/v1\/checkout\/click-token/);
  assert.match(SCRIPT, /'\/go\/pro-annual' : '\/go\/pro-direct'/);
  assert.match(SCRIPT, /location\.href = url\.toString\(\)/, 'a failed token falls back to the checkout page');
  assert.match(SCRIPT, /!ev\.isTrusted \|\| !gestureSeen/, 'only a real click goes direct');
});

function runFunnel({ search = '', pathname = '/', optedOut = false } = {}) {
  const listeners = {};
  const sent = [];
  const gtag = [];
  const context = {
    window: { gtag: (...args) => gtag.push(args) },
    navigator: { globalPrivacyControl: optedOut, sendBeacon: (_url, blob) => { sent.push(blob); return true; } },
    location: { search, pathname, href: `https://thumbgate.ai${pathname}${search}`, origin: 'https://thumbgate.ai' },
    document: {
      addEventListener: (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); },
      querySelectorAll: () => [],
    },
    sessionStorage: { getItem: () => null },
    URLSearchParams,
    URL,
    JSON,
    Blob: class { constructor(parts) { this.text = parts.join(''); } },
    fetch: () => Promise.reject(new Error('offline')),
  };
  context.window.addEventListener = () => {};
  context.window.navigator = context.navigator;
  vm.runInNewContext(SCRIPT, context);
  const click = (attrs) => {
    const el = { getAttribute: (k) => (k in attrs ? attrs[k] : null), hasAttribute: (k) => k in attrs };
    el.closest = () => el;
    for (const fn of listeners.click || []) fn({ target: el, button: 0, isTrusted: false });
  };
  return { click, sent, gtag, context, listeners };
}

test('direct checkout sends the visit facts and posts the longest token whole', async () => {
  const gate = require('../scripts/checkout-human-gate').createHumanGate({ secret: ['unit', 'test'].join('-'), env: {} });
  const headers = { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15', accept: 'text/html' };
  for (const optedOut of [false, true]) {
    const { context, listeners } = runFunnel({ pathname: `/${'p'.repeat(199)}`, optedOut });
    let posted = null; let body = null; let token = null;
    Object.assign(context.document, {
      referrer: 'https://thumbgate.ai/',
      createElement: () => ({ style: {}, children: [], appendChild(c) { this.children.push(c); }, submit() { posted = this; } }),
      body: { appendChild() {} },
    });
    context.performance = { now: () => 9000 };
    context.navigator.webdriver = false;
    context.fetch = async (_url, options) => {
      body = JSON.parse(options.body);
      token = gate.issueToken({ headers, ...body });
      return { ok: true, json: async () => ({ token }) };
    };
    context.window.fetch = context.fetch;
    const attrs = { href: '/checkout/pro', 'data-cta-id': 'c'.repeat(80) };
    const link = { href: 'https://thumbgate.ai/checkout/pro', getAttribute: (k) => attrs[k] ?? null, setAttribute() {}, removeAttribute() {}, hasAttribute: (k) => k in attrs };
    link.closest = () => link;
    for (const type of ['pointerdown', 'click']) {
      for (const fn of listeners[type] || []) fn({ type, target: link, button: 0, isTrusted: true, preventDefault() {} });
    }
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(body.visit, optedOut ? { optOut: true } : { automated: false, fromSite: true, seconds: 9 });
    const value = posted.children.find((input) => input.name === 'click_token').value;
    assert.ok(token.length > 512, 'long enough to prove the point');
    assert.equal(value, token);
    const admitted = gate.admit({ method: 'POST', headers, token: value });
    assert.equal(admitted.ok, true, admitted.reason);
    assert.equal(admitted.humanClick.visitFacts.visitSecondsToClick, optedOut ? 'not_recorded' : '2_to_10');
  }
});

test('direct checkout skips plan_id=team links and shows Opening Stripe... loading feedback on Pro links (AGENT-3790)', async () => {
  const { context, listeners } = runFunnel({ pathname: '/' });
  let fetchCalls = 0;
  context.fetch = async () => { fetchCalls += 1; return { ok: false, json: async () => ({}) }; };
  context.window.fetch = context.fetch;

  const teamAttrs = { href: '/checkout/pro?plan_id=team&seat_count=2' };
  let teamPrevented = false;
  const teamLink = {
    href: 'https://thumbgate.ai/checkout/pro?plan_id=team&seat_count=2',
    textContent: 'Choose Team seats',
    getAttribute: (k) => teamAttrs[k] ?? null,
    setAttribute(k, v) { teamAttrs[k] = v; },
    removeAttribute(k) { delete teamAttrs[k]; },
    hasAttribute: (k) => k in teamAttrs,
  };
  teamLink.closest = () => teamLink;
  for (const type of ['pointerdown', 'click']) {
    for (const fn of listeners[type] || []) fn({ type, target: teamLink, button: 0, isTrusted: true, preventDefault() { teamPrevented = true; } });
  }
  assert.equal(teamPrevented, false, 'Team links must not be hijacked into Pro direct checkout');
  assert.equal(fetchCalls, 0);

  const proAttrs = { href: '/checkout/pro' };
  const proLink = {
    href: 'https://thumbgate.ai/checkout/pro',
    textContent: 'Get Pro',
    getAttribute: (k) => proAttrs[k] ?? null,
    setAttribute(k, v) { proAttrs[k] = v; },
    removeAttribute(k) { delete proAttrs[k]; },
    hasAttribute: (k) => k in proAttrs,
  };
  proLink.closest = () => proLink;
  for (const fn of listeners.click || []) fn({ type: 'click', target: proLink, button: 0, isTrusted: true, preventDefault() {} });
  assert.equal(proLink.textContent, 'Opening Stripe...', 'clicked Pro link shows loading state immediately');
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(proLink.textContent, 'Get Pro', 'failed click-token restores original label before fallback');
});

test('every data-cta-id click and every install copy is one GA4 event and one first-party ping', () => {
  const { click, sent, gtag } = runFunnel({ search: '?utm_source=reddit', pathname: '/' });
  click({ 'data-cta-id': 'hero_demo_link', href: '/demo?x=1' });
  click({ 'data-cta-id': 'hero_install_copy', 'data-copy-install': '' });
  assert.deepEqual(gtag.map((g) => g[1]), ['cta_click', 'install_copy']);
  assert.equal(gtag[0][2].cta_id, 'hero_demo_link');
  assert.equal(gtag[0][2].href, '/demo');
  assert.equal(gtag[1][2].ref, 'reddit');
  assert.equal(sent.length, 2);
  assert.match(sent[1].text, /"event":"install_copy"/);
  // The first-party ping must survive the ingestion schema with its CTA id and campaign intact.
  const { sanitizeTelemetryPayload } = require('../scripts/telemetry-analytics');
  const stored = sanitizeTelemetryPayload(JSON.parse(sent[0].text), {});
  assert.equal(stored.eventType, 'cta_click');
  assert.equal(stored.ctaId, 'hero_demo_link');
  assert.equal(stored.utmSource, 'reddit');
  assert.equal(sanitizeTelemetryPayload(JSON.parse(sent[1].text), {}).ctaId, 'hero_install_copy');
  assert.doesNotMatch(sent[0].text, /site_funnel/, 'no made-up source that would be stored as the utm source');
});

test('direct checkout leaves unknown UTM values out so the server can restore the landing campaign', () => {
  assert.doesNotMatch(SCRIPT, /fields\.utm_source = 'website'|utm_medium = 'direct_checkout'/);
  assert.match(SCRIPT, /if \(!fields\[k\]\) return;/, 'empty values are not posted');
});

test('links that already report their own click are not counted twice; GPC visitors send nothing', () => {
  const own = runFunnel();
  own.click({ 'data-cta-id': 'final_pro_checkout', 'data-offer-link': '' });
  assert.equal(own.gtag.length, 0);
  const gpc = runFunnel({ optedOut: true });
  gpc.click({ 'data-cta-id': 'hero_demo_link' });
  assert.equal(gpc.gtag.length + gpc.sent.length, 0);
});

test('the install ref is the campaign, else the page name', () => {
  assert.equal(runFunnel({ search: '?utm_source=Hacker%20News' }).context.window.tgInstallRef(), 'hackernews');
  assert.equal(runFunnel({ pathname: '/' }).context.window.tgInstallRef(), 'home');
  assert.equal(runFunnel({ pathname: '/learn/claude-code-deleted-my-files' }).context.window.tgInstallRef(), 'claude-code-deleted-my-files');
});

test('both helpers fan out once and preserve legacy destinations, respecting GPC, DNT and consent', () => {
  const helper = fs.readFileSync(path.join(__dirname, '../public/tg-analytics.js'), 'utf8');
  for (const mode of ['granted', 'gpc', 'dnt', 'window-dnt', 'denied']) {
    const { context, sent, gtag, click } = runFunnel({ search: '?email=private' });
    const events = [];
    const plausible = [];
    const w = context.window;
    w.localStorage = { getItem: () => mode === 'denied' ? 'denied' : 'granted' };
    w.posthog = { capture: (name, props) => events.push({ name, props }) };
    w.plausible = (name) => plausible.push(name);
    if (mode === 'gpc') context.navigator.globalPrivacyControl = true;
    if (mode === 'dnt') context.navigator.doNotTrack = '1';
    if (mode === 'window-dnt') w.doNotTrack = '1';
    vm.runInNewContext(helper, context);
    click({ 'data-cta-id': 'hero_install_copy_primary', 'data-copy-plugin': '' });
    click({ 'data-cta-id': 'hero_install_copy', 'data-copy-install': '' });
    click({ 'data-cta-id': 'nav_install_free', href: '#install' });
    w.tgTrack('pricing_view', { email: 'private', utm_source: 'private' });
    w.tgFunnelTrack('click_pro_cta', { plan_id: 'team', href: 'private', cta_id: 'private' });
    if (mode !== 'granted') {
      assert.deepEqual(events, [], mode);
      continue;
    }
    assert.deepEqual(events.map((e) => e.name), ['install_click', 'install_click', 'install_click', 'pricing_view', 'click_pro_cta']);
    assert.equal(events[4].props.plan_id, 'team');
    assert.doesNotMatch(JSON.stringify(events), /private/);
    assert.deepEqual(plausible, ['install_copy', 'install_copy', 'cta_click', 'pricing_view', 'click_pro_cta']);
    assert.deepEqual(gtag.map((e) => e[1]), plausible);
    assert.equal(sent.length, 4);
    w.posthog.capture = () => { throw new Error('offline'); };
    w.tgFunnelTrack('cta_click');
    assert.equal(sent.length, 5);
  }
});

test('only the homepage demo link generates a PostHog CTA, with no href or teaching button duplicates', () => {
  const { context, click, gtag, sent } = runFunnel({ search: '?utm_campaign=private' });
  const events = [];
  context.window.localStorage = { getItem: () => 'granted' };
  context.window.posthog = { capture: (name, props) => events.push([name, { ...props }]) };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/tg-analytics.js'), 'utf8'), context);
  click({ 'data-cta-id': 'hero_interactive_demo', href: '/play?private' });
  click({ 'data-cta-id': 'teach_demo_thumbs_down' });
  click({ 'data-cta-id': 'teach_demo_new_session' });
  assert.deepEqual(events, [['cta_click', { page: '/', cta_id: 'hero_interactive_demo' }]]);
  assert.equal(gtag.length, 3);
  assert.equal(sent.length, 3);
});

test('PostHog funnel steps fire PostHog-only with allowlisted plan and billing cycle, never UTM values', () => {
  const helper = fs.readFileSync(path.join(__dirname, '../public/tg-analytics.js'), 'utf8');
  const run = (pathname) => {
    const listeners = {};
    const beacons = [];
    const gtag = [];
    const storage = { thumbgate_analytics_consent: 'granted', thumbgate_posthog_consent: 'granted' };
    const context = {
      navigator: { sendBeacon: () => true },
      localStorage: { getItem: (k) => storage[k] || null },
      location: { search: '?utm_source=private&utm_campaign=private', pathname, href: `https://thumbgate.ai${pathname}`, origin: 'https://thumbgate.ai' },
      document: { addEventListener: (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); } },
      sessionStorage: { getItem: () => null },
      addEventListener: () => {},
      URLSearchParams, URL, JSON, Blob,
      fetch: () => Promise.reject(new Error('offline')),
    };
    context.window = context;
    vm.runInNewContext(helper, context);
    context.posthog = { capture: (name, props) => beacons.push({ name, props }) };
    context.gtag = (...args) => gtag.push(args);
    vm.runInNewContext(SCRIPT, context);
    const click = (href) => {
      const el = { getAttribute: (k) => (k === 'href' ? href : null), hasAttribute: () => false };
      el.closest = () => el;
      for (const fn of listeners.click || []) fn({ target: el, button: 0, isTrusted: false });
    };
    return { context, beacons, gtag, click };
  };
  const pricing = run('/pricing');
  const names = pricing.beacons.map((b) => b.name);
  assert.ok(names.includes('pricing_viewed'), 'pricing view step');
  assert.ok(!run('/install').beacons.some((b) => b.name === 'pricing_viewed'), 'only on /pricing');
  pricing.click('/checkout/pro?billing_cycle=annual&utm_source=private');
  const cta = pricing.beacons.find((b) => b.name === 'checkout_cta_clicked');
  assert.ok(cta, 'checkout CTA step');
  assert.equal(cta.props.plan_id, 'pro');
  assert.equal(cta.props.billing_cycle, 'annual');
  assert.equal(cta.props.page, '/pricing');
  pricing.context.tgPostHogCapture('checkout_stripe_redirect', { plan_id: 'pro', billing_cycle: 'monthly' });
  pricing.context.tgPostHogCapture('pilot_requested', {});
  pricing.context.tgPostHogCapture('checkout_page_viewed', {});
  const all = pricing.beacons.map((b) => b.name);
  assert.ok(all.includes('checkout_stripe_redirect') && all.includes('pilot_requested'));
  assert.ok(!all.includes('checkout_page_viewed'), 'events outside the allowlist stay dropped');
  assert.doesNotMatch(JSON.stringify(pricing.beacons), /private/);
  assert.ok(!pricing.gtag.some((g) => /pricing_viewed|checkout_cta_clicked/.test(String(g[1]))), 'GA counts unchanged');
  // The direct Stripe posts report the redirect step.
  assert.match(SCRIPT, /tgPostHogCapture\('checkout_stripe_redirect'/);
  assert.match(fs.readFileSync(path.join(__dirname, '../public/pricing.html'), 'utf8'), /tgPostHogCapture\('checkout_stripe_redirect'/);
  assert.match(fs.readFileSync(path.join(__dirname, '../public/pilot.html'), 'utf8'), /tgPostHogCapture\('pilot_requested'/);
});
