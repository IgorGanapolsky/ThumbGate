'use strict';

// One Team purchase path (Dec 12, 2026): every Team entry point goes to the /pricing seat picker, the confirmation
// page lets the buyer change seats (2 by default, $48/month) and keeps the choice on Back and refresh, and a quote can
// be copied for a manager without opening Stripe.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
const read = (f) => fs.readFileSync(path.join(PUBLIC_DIR, f), 'utf8');
const { renderCheckoutIntentPage } = require('../src/api/server').__test__;

function teamPage(query) {
  return renderCheckoutIntentPage('', new URL(`https://thumbgate.ai/checkout/pro?${query}`));
}

test('home, install and pricing all send Team to the same seat picker', () => {
  assert.match(read('index.html'), /href="\/pricing#team-seats"/);
  assert.match(read('install.html'), /href="\/pricing\?[^"]*#team-seats"/);
  const pricing = read('pricing.html');
  // The stage card no longer skips the seat picker with a fixed two-seat checkout link.
  assert.doesNotMatch(pricing, /href="\/checkout\/pro\?plan_id=team/);
  assert.match(pricing, /href="#team-seats"[^>]*data-cta-id="pricing_stage_team_seats"[^>]*>Choose Team seats: \$24\/user\/month, 2 seats minimum</);
  assert.match(pricing, /id="team-seat-count"[^>]*value="2"/);
  assert.match(pricing, /searchParams|URLSearchParams\(window\.location\.search\)\.get\('seat_count'\)/);
});

test('the Team confirmation page defaults to 2 seats ($48/month), not more', () => {
  const html = teamPage('plan_id=team');
  assert.match(html, /id="team-price">\$48</);
  assert.match(html, /\/mo for 2 seats/);
  assert.match(html, /name="seat_count" value="2"/);
  assert.match(html, /id="team-seat-count"[^>]*min="2"[^>]*value="2"/);
});

test('the Team confirmation page shows the chosen seats and links Back to pricing with them', () => {
  const html = teamPage('plan_id=team&seat_count=5');
  assert.match(html, /id="team-price">\$120</);
  assert.match(html, /name="seat_count" value="5"/);
  assert.match(html, /href="\/pricing\?seat_count=5#team-seats" id="team-back"/);
  // The old "choose your seats" link reset the choice to 2 seats.
  assert.doesNotMatch(html, /checkout\/pro\?plan_id=team&amp;seat_count=2/);
  assert.match(html, /Copy quote for approval/);
});

test('the Pro confirmation page points Team buyers to the Team page, which has the seat picker', () => {
  const html = teamPage('plan_id=pro');
  assert.match(html, /href="\/checkout\/pro\?plan_id=team&amp;seat_count=2"[^>]*>choose your seats</);
  assert.doesNotMatch(html, /id="team-seat-count"/);
  assert.doesNotMatch(html, /Copy quote for approval/);
});

// Runs the page's own inline Team script against a tiny DOM stand-in.
function runTeamScript(html, startUrl) {
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  const code = scripts.find((s) => s.includes('team-seat-count'));
  assert.ok(code, 'team script present');
  const el = (value = '') => {
    const node = { value, textContent: '', attrs: {}, listeners: {} };
    node.addEventListener = (type, fn) => { (node.listeners[type] ||= []).push(fn); };
    node.setAttribute = (k, v) => { node.attrs[k] = v; };
    return node;
  };
  const ids = {
    'team-seat-count': el(String(/id="team-seat-count"[^>]*value="(\d+)"/.exec(html)[1])),
    'team-price': el(), 'team-unit': el(), 'checkout-cta': el(), 'team-back': el(),
    'team-copy-quote': el(), 'team-copy-status': el(),
  };
  const hidden = el(/name="seat_count" value="(\d+)"/.exec(html)[1]);
  let url = startUrl;
  const copied = [];
  const sandbox = {
    document: {
      getElementById: (id) => ids[id] || null,
      querySelector: (sel) => (sel.includes('seat_count') ? hidden : null),
    },
    window: { location: { get href() { return url; } }, history: { replaceState: (_s, _t, next) => { url = next; } } },
    navigator: { clipboard: { writeText: (t) => { copied.push(t); return Promise.resolve(); } } },
    URL,
    Number,
    Math,
    String,
  };
  vm.runInNewContext(code, sandbox);
  return { ids, hidden, copied, url: () => url };
}

test('changing seats on the confirmation page updates price, the Stripe field, the URL and Back', async () => {
  const html = teamPage('plan_id=team&seat_count=2');
  const page = runTeamScript(html, 'https://thumbgate.ai/checkout/pro?plan_id=team&seat_count=2');
  assert.equal(page.ids['team-price'].textContent, '$48');
  page.ids['team-seat-count'].value = '7';
  page.ids['team-seat-count'].listeners.input.forEach((fn) => fn());
  assert.equal(page.ids['team-price'].textContent, '$168');
  assert.equal(page.hidden.value, '7');
  assert.match(page.url(), /seat_count=7/);
  assert.equal(page.ids['team-back'].attrs.href, '/pricing?seat_count=7#team-seats');
  // Below the minimum is raised to 2 seats, never 0 or 1.
  page.ids['team-seat-count'].value = '1';
  page.ids['team-seat-count'].listeners.input.forEach((fn) => fn());
  assert.equal(page.hidden.value, '2');
  assert.equal(page.ids['team-price'].textContent, '$48');
});

test('Copy quote for approval copies plain text and opens nothing', async () => {
  const html = teamPage('plan_id=team&seat_count=3');
  const page = runTeamScript(html, 'https://thumbgate.ai/checkout/pro?plan_id=team&seat_count=3');
  page.ids['team-copy-quote'].listeners.click.forEach((fn) => fn());
  await new Promise((r) => setImmediate(r));
  assert.equal(page.copied.length, 1);
  assert.match(page.copied[0], /^ThumbGate Team quote: 3 seats x \$24\/user\/month = \$72\/month /);
  assert.match(page.copied[0], /https:\/\/thumbgate\.ai\/checkout\/pro\?plan_id=team&seat_count=3$/);
  assert.doesNotMatch(page.copied[0], /<|>/, 'plain text only');
  assert.equal(page.ids['team-copy-status'].textContent, 'Quote copied. Nothing was charged.');
});
