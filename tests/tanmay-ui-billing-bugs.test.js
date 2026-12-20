'use strict';

// Regression tests for the three bugs Tanmay Dumbre reported on Dec 18, 2026:
//  1. Hook Inspector kept stale findings after entering `null`.
//  2. Billing portal errors asked for a Stripe customer ID while the form asks for a
//     license key or checkout session ID.
//  3. Diagrams were unreadable / hover-only on phones (~375-430px).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

let chromium = null;
try { ({ chromium } = require('playwright')); } catch { /* browser checks skipped */ }
const launch = async () => {
  const opts = fs.existsSync('/usr/bin/google-chrome') ? { executablePath: '/usr/bin/google-chrome' } : {};
  return chromium.launch(opts);
};

// ---------- Bug 1: Hook Inspector ----------

test('hook inspector: null / non-object / empty input replaces earlier findings', { skip: !chromium && 'playwright unavailable' }, async () => {
  const browser = await launch();
  try {
    const page = await browser.newPage();
    await page.goto('file://' + path.join(root, 'public/tools/hook-inspector.html'));
    const out = () => page.locator('#out').innerText();
    const type = async (value) => {
      await page.fill('#cfg', value);
      await page.dispatchEvent('#cfg', 'input');
    };

    const initial = await out();
    assert.ok(initial.trim().length > 0, 'sample config renders findings');
    const staleMarker = initial.includes('Fail-open') ? 'Fail-open' : initial.trim().split('\n').pop();

    await type('null');
    let text = await out();
    assert.match(text, /NOT A CONFIG/);
    assert.match(text, /null/);
    assert.ok(!text.includes(staleMarker), 'stale findings cleared after null');

    await type('{"disableAllHooks": true}');
    assert.match(await out(), /disableAllHooks is true/);
    await type('   ');
    text = await out();
    assert.match(text, /EMPTY/);
    assert.doesNotMatch(text, /disableAllHooks is true/);

    for (const bad of ['42', '"hello"', 'true', '[1,2]']) {
      await type('{"disableAllHooks": true}');
      await type(bad);
      text = await out();
      assert.match(text, /NOT A CONFIG/, `${bad} shows a clean state`);
      assert.doesNotMatch(text, /disableAllHooks is true/, `${bad} clears stale findings`);
    }

    await type('{bad json');
    assert.match(await out(), /PARSE ERROR/);

    await type('{"disableAllHooks": true}');
    assert.match(await out(), /disableAllHooks is true/);
  } finally {
    await browser.close();
  }
});

// ---------- Bug 2: billing portal identifier ----------

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-tanmay-billing-'));
process.env.THUMBGATE_FEEDBACK_DIR = tmpDir;
process.env.THUMBGATE_LOCAL_STORAGE_DIR = tmpDir;
process.env.THUMBGATE_ALLOW_INSECURE = 'true';
const savedStripe = process.env.STRIPE_SECRET_KEY;
process.env.STRIPE_SECRET_KEY = '';

test('billing portal: form label and error messages name the same identifier', async () => {
  const { startServer } = require('../src/api/server');
  const handle = await startServer({ port: 0, host: '127.0.0.1' });
  const origin = `http://127.0.0.1:${handle.port}`;
  try {
    const page = await (await fetch(`${origin}/portal`)).text();
    const label = (page.match(/<label for="key">([^<]+)<\/label>/) || [])[1] || '';
    assert.equal(label.trim(), 'License Key or Checkout Session ID');

    const billingSrc = read('scripts/billing.js');
    assert.doesNotMatch(billingSrc, /Stripe customer ID \(cus_\.\.\.\) is required/);
    assert.doesNotMatch(billingSrc, /license key, session ID, or customer ID is required/);
    const msg = (billingSrc.match(/const BILLING_PORTAL_IDENTIFIER_ERROR = '([^']+)'/) || [])[1] || '';
    assert.match(msg, /license key or checkout session ID/i);
    assert.doesNotMatch(msg, /customer ID/i);

    const res = await fetch(`${origin}/v1/billing/portal`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
    });
    assert.equal(res.status, 400);
    const problem = await res.json();
    assert.match(problem.detail, /license key or checkout session ID/i);
    assert.doesNotMatch(problem.detail, /customer ID/i);
  } finally {
    handle.server.closeAllConnections?.(); await new Promise((resolve) => handle.server.close(resolve));
  }
});

test('billing portal: a checkout session id typed into the single key field is treated as a session id', () => {
  const server = read('src/api/server.js');
  assert.match(server, /\/\^cs_\(live\|test\)_\/\.test\(effectiveKey\)/);
  assert.match(server, /\/\^cs_\(live\|test\)_\/\.test\(bodyApiKey\)/);
});

test.after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  if (savedStripe === undefined) delete process.env.STRIPE_SECRET_KEY;
  else process.env.STRIPE_SECRET_KEY = savedStripe;
});

// ---------- Bug 3: diagrams on phones ----------

test('architecture page: every diagram is swipeable and opens full size on tap', () => {
  const html = read('public/architecture.html');
  const figures = (html.match(/<figure>/g) || []).length;
  assert.equal(figures, 5);
  assert.equal((html.match(/class="diagram-scroll" tabindex="0"/g) || []).length, figures);
  assert.equal((html.match(/class="diagram-link" href="\/assets\/diagrams\//g) || []).length, figures);
  assert.match(html, /@media \(max-width:760px\)[\s\S]*\.diagram-scroll img \{[^}]*min-width:760px/);
  assert.match(html, /class="diagram-hint"/);
});

test('dashboard flow diagram: tap hint, selected state, and readable width on phones', () => {
  const html = read('public/dashboard.html');
  assert.match(html, /class="flow-diagram-scroll" tabindex="0"/);
  assert.match(html, /Tap a step to see what it does/);
  assert.match(html, /\[data-flow-step\]\[aria-expanded="true"\] \.flow-node/);
  assert.match(html, /\.flow-diagram-scroll \.flow-diagram\{min-width:800px/);
});

test('diagrams stay readable and do not overflow the page at 390px', { skip: !chromium && 'playwright unavailable' }, async () => {
  const browser = await launch();
  try {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const page = await ctx.newPage();

    await page.goto('file://' + path.join(root, 'public/architecture.html'));
    let m = await page.evaluate(() => {
      const img = document.querySelector('.diagram-scroll img');
      const scroller = document.querySelector('.diagram-scroll');
      return {
        imgWidth: img.getBoundingClientRect().width,
        swipeable: scroller.scrollWidth > scroller.clientWidth,
        pageOverflow: document.documentElement.scrollWidth > window.innerWidth,
        hintVisible: getComputedStyle(document.querySelector('.diagram-hint')).display !== 'none',
      };
    });
    assert.ok(m.imgWidth >= 720 && m.imgWidth <= 900, `architecture diagram width ${m.imgWidth} should be 720-900`);
    assert.ok(m.swipeable, 'architecture diagram scrolls sideways');
    assert.ok(!m.pageOverflow, 'architecture page itself does not overflow');
    assert.ok(m.hintVisible, 'mobile hint visible');

    // Serve through the API server so the dashboard bootstrap placeholder is replaced
    // and the page's scripts (including the diagram click handlers) run as in production.
    const { startServer } = require('../src/api/server');
    const handle = await startServer({ port: 0, host: '127.0.0.1' });
    try {
    await page.goto(`http://127.0.0.1:${handle.port}/dashboard`);
    await page.evaluate(() => {
      try { loadDemo(); } catch { /* demo optional */ }
      const dc = document.getElementById('dashboardContent');
      if (dc) dc.style.display = 'block';
      try { switchTab('gates'); } catch { /* tab optional */ }
      document.getElementById('tab-gates').classList.add('active');
    });
    m = await page.evaluate(() => {
      const svg = document.querySelector('.flow-diagram');
      const scroller = document.querySelector('.flow-diagram-scroll');
      const label = svg.querySelector('.flow-text');
      const scale = svg.getBoundingClientRect().width / 800;
      return {
        svgWidth: svg.getBoundingClientRect().width,
        labelPx: parseFloat(getComputedStyle(label).fontSize) * scale,
        swipeable: scroller.scrollWidth > scroller.clientWidth,
        pageOverflow: document.documentElement.scrollWidth > window.innerWidth,
      };
    });
    assert.ok(m.svgWidth >= 800, `flow diagram width ${m.svgWidth} >= 800`);
    assert.ok(m.labelPx >= 10, `flow diagram label renders at ${m.labelPx.toFixed(1)}px`);
    assert.ok(m.swipeable, 'flow diagram scrolls sideways');
    assert.ok(!m.pageOverflow, 'dashboard does not overflow');

    // Headless file:// pages here do not scroll, so dispatch the tap's click directly.
    await page.evaluate(() => document.querySelector('[data-flow-step="hook"]').dispatchEvent(new MouseEvent('click', { bubbles: true })));
    const state = await page.evaluate(() => ({
      expanded: document.querySelector('[data-flow-step="hook"]').getAttribute('aria-expanded'),
      panelHidden: document.getElementById('flowExplanation').hidden,
    }));
    assert.equal(state.expanded, 'true');
    assert.equal(state.panelHidden, false);
    } finally {
      handle.server.closeAllConnections?.(); await new Promise((resolve) => handle.server.close(resolve));
    }
  } finally {
    await browser.close();
  }
});
