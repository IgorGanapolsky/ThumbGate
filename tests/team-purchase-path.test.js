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

test('Pro checkout drops the conflicting 7-day local trial note and says no card is needed today', () => {
  for (const query of ['', 'plan_id=pro&billing_cycle=monthly', 'plan_id=pro&billing_cycle=annual']) {
    const pro = teamPage(query);
    assert.doesNotMatch(pro, /local Pro trial/i);
    assert.doesNotMatch(pro, /activate your Pro key on the same computer/i);
    assert.match(pro, /No card needed today/);
    assert.doesNotMatch(pro, /paying now keeps/i);
  }
  assert.doesNotMatch(teamPage('plan_id=team&seat_count=3'), /local Pro trial|activate your Pro key on the same computer/i);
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

test('Pro billing switches retain journey IDs in both directions without copying private fields', () => {
  const initial = new URL('https://thumbgate.ai/checkout/pro?install_id=cli%2B42&trace_id=a%26b&session_id=demo_A&utm_source=cli&customer_email=buyer%40example.test&confirm=1');
  const render = url => renderCheckoutIntentPage('', url, { includeHiddenAttribution: true });
  const switchUrl = html => new URL(html.match(/href="(\/checkout\/pro\?billing_cycle=[^"]+)"/)[1].replaceAll('&amp;', '&'), initial);
  let page = render(initial);
  for (const [cycle, action, price] of [['annual', '/go/pro-annual', '$149/year'], ['monthly', '/go/pro-direct', '$19/month']]) {
    assert.ok(page.includes(`Switch to ${price}`));
    const url = switchUrl(page);
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      billing_cycle: cycle, install_id: 'cli+42', trace_id: 'a&b', session_id: 'demo_A', utm_source: 'cli',
    });
    page = render(url);
    assert.ok(page.includes(`action="${action}"`));
    assert.match(page, /name="install_id" value="cli\+42"/);
    assert.match(page, /name="trace_id" value="a&amp;b"/);
    assert.match(page, /name="session_id" value="demo_A"/);
  }
  assert.equal(switchUrl(renderCheckoutIntentPage('', initial)).search, '?billing_cycle=annual');
  assert.doesNotMatch(teamPage('plan_id=team'), /Switch to \$/);
});

test('the Pro confirmation page points Team buyers to the Team page, which has the seat picker', () => {
  const html = teamPage('plan_id=pro');
  assert.match(html, /href="\/checkout\/pro\?plan_id=team&amp;seat_count=2"[^>]*>choose your seats</);
  assert.doesNotMatch(html, /id="team-seat-count"/);
  assert.doesNotMatch(html, /Copy quote for approval/);
});

// Runs the page's own inline Team script against a tiny DOM stand-in.
function runTeamScript(html, startUrl) {
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script[^>]*>/gi)].map((m) => m[1]);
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
  for (const invalid of ['1', '', '3.5', '101', '0', '-2']) {
    page.ids['team-seat-count'].value = invalid;
    page.ids['team-seat-count'].listeners.input.forEach((fn) => fn());
    assert.equal(page.hidden.value, '');
    assert.equal(page.ids['team-price'].textContent, '');
    assert.equal(page.ids['checkout-cta'].disabled, true);
    assert.equal(page.ids['team-copy-quote'].disabled, true);
    page.ids['team-copy-quote'].listeners.click.forEach((fn) => fn());
    assert.equal(page.copied.length, 0);
  }
  page.ids['team-seat-count'].value = '100';
  page.ids['team-seat-count'].listeners.input.forEach((fn) => fn());
  assert.equal(page.ids['checkout-cta'].disabled, false);
  assert.equal(page.ids['team-copy-quote'].disabled, false);
  assert.equal(page.hidden.value, '100');
  assert.equal(page.ids['team-price'].textContent, '$2400');
});

test('Copy quote for approval copies plain text and opens nothing', async () => {
  const html = teamPage('plan_id=team&seat_count=3');
  const page = runTeamScript(html, 'https://thumbgate.ai/checkout/pro?plan_id=team&seat_count=3');
  page.ids['team-copy-quote'].listeners.click.forEach((fn) => fn());
  await new Promise((r) => setImmediate(r));
  assert.equal(page.copied.length, 1);
  assert.match(page.copied[0], /^ThumbGate Team quote: 3 seats x \$24\/user\/month = \$72\/month /);
  assert.match(page.copied[0], /https:\/\/thumbgate\.ai\/checkout\/pro\?plan_id=team&seat_count=3$/);
  if (page.copied[0].includes('14-day free trial')) assert.match(page.copied[0], /no card needed to start/);
  assert.doesNotMatch(page.copied[0], /<|>/, 'plain text only');
  assert.equal(page.ids['team-copy-status'].textContent, 'Quote copied. Nothing was charged.');
});

test('a quote copied from the pay-now Team page links back to paying today, not to a trial', async () => {
  const url = 'plan_id=team&seat_count=3&trial=0';
  const page = runTeamScript(teamPage(url), `https://thumbgate.ai/checkout/pro?${url}`);
  page.ids['team-copy-quote'].listeners.click.forEach((fn) => fn());
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(page.copied[0], /\(charged at checkout\)/);
  assert.match(page.copied[0], /checkout\/pro\?plan_id=team&seat_count=3&trial=0$/);
});

test('changing seats clears a pending copy result even after returning to the original value', async () => {
  const page = runTeamScript(teamPage('plan_id=team&seat_count=3'), 'https://thumbgate.ai/checkout/pro?plan_id=team&seat_count=3');
  const input = page.ids['team-seat-count'];
  page.ids['team-copy-quote'].listeners.click.forEach((fn) => fn());
  for (const value of ['4', '3']) {
    input.value = value;
    input.listeners.input.forEach((fn) => fn());
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(page.ids['team-copy-status'].textContent, '');
});

test('pricing validates quantities before copying and discloses that no card is needed to start', () => {
  const html = read('pricing.html');
  const source = html.slice(html.indexOf('// Team seat form:'), html.indexOf("form.addEventListener('submit'", html.indexOf('// Team seat form:')));
  assert.match(source, /input.validity.valid/);
  assert.match(source, /copyBtn.disabled = !n/);
  assert.match(source, /no card needed to start/);
  assert.doesNotMatch(source, /Math\.round|seatsOf\(\) \|\| 2/);
});
