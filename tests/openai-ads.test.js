'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { SECURITY_HEADERS } = require('../src/api/security-headers');
const ads = require('../scripts/openai-ads');

const ENV = { OPENAI_ADS_PIXEL_ID: 'pix_test', OPENAI_ADS_CAPI_KEY: 'sk-test-not-real' };
const NOW = 1_800_000_000_000;

function session(overrides = {}) {
  return {
    id: 'cs_live_abc',
    livemode: true,
    mode: 'subscription',
    payment_status: 'paid',
    amount_total: 1900,
    currency: 'usd',
    created: Math.floor(NOW / 1000) - 60,
    customer_details: { email: 'buyer@example.com', name: 'Buyer Name', phone: '+15555550100' },
    metadata: { planId: 'pro', oai_oppref: 'opp123', oai_obref: 'ob456', oai_source_url: 'https://thumbgate.ai/pricing?oppref=opp123' },
    ...overrides,
  };
}

test('payload has the documented fields, cents and no personal data', () => {
  const event = ads.buildCapiEvent(session(), ENV, NOW);
  assert.equal(event.id, 'cs_live_abc');
  assert.equal(event.type, 'subscription_created');
  assert.equal(event.action_source, 'web');
  assert.equal(event.source_url, 'https://thumbgate.ai/pricing');
  assert.equal(event.oppref, 'opp123');
  assert.deepEqual(event.user, { obref: 'ob456' });
  assert.deepEqual(event.data, { type: 'plan_enrollment', plan_id: 'pro', amount: 1900, currency: 'USD' });
  assert.ok(Number.isInteger(event.timestamp_ms));
  const wire = JSON.stringify(event);
  for (const pii of ['buyer@example.com', 'Buyer Name', '5555550100']) assert.ok(!wire.includes(pii), pii);
});

test('no ad references means no consent: nothing is reported', () => {
  assert.equal(ads.buildCapiEvent(session({ metadata: { planId: 'pro' } }), ENV, NOW), null);
  assert.equal(ads.buildCapiEvent(session({ metadata: { planId: 'pro', oai_source_url: 'https://thumbgate.ai/pricing' } }), ENV, NOW), null);
});

test('only oppref (no obref) still reports, without a user object', () => {
  const event = ads.buildCapiEvent(session({ metadata: { planId: 'pro', oai_oppref: 'opp1' } }), ENV, NOW);
  assert.equal(event.oppref, 'opp1');
  assert.equal(event.user, undefined);
  assert.match(event.source_url, /^https:\/\/thumbgate\.ai\//);
});

test('the source url never carries a query string or fragment', () => {
  const event = ads.buildCapiEvent(session({ metadata: { oai_oppref: 'o', oai_source_url: 'https://thumbgate.ai/pricing?customer_email=buyer%40example.com#x' } }), ENV, NOW);
  assert.equal(event.source_url, 'https://thumbgate.ai/pricing');
  assert.ok(!JSON.stringify(event).includes('buyer'));
});

test('one-time payments become order_created', () => {
  const event = ads.buildCapiEvent(session({ mode: 'payment' }), ENV, NOW);
  assert.equal(event.type, 'order_created');
  assert.equal(event.data.type, 'contents');
  assert.equal(event.data.amount, 1900);
});

test('test mode, zero amount, synthetic and owner purchases are never reported', () => {
  assert.equal(ads.buildCapiEvent(session({ livemode: false }), ENV, NOW), null);
  assert.equal(ads.buildCapiEvent(session({ amount_total: 0 }), ENV, NOW), null);
  assert.equal(ads.buildCapiEvent(session({ metadata: { synthetic: 'true' } }), ENV, NOW), null);
  const owner = { ...ENV, THUMBGATE_OWNER_EMAILS: 'Buyer@Example.com' };
  assert.equal(ads.buildCapiEvent(session(), owner, NOW), null);
  const alias = session({ customer_details: { email: 'buyer+ads@example.com' } });
  assert.equal(ads.buildCapiEvent(alias, owner, NOW), null, 'plus alias of an owner');
  assert.ok(ads.buildCapiEvent(session({ customer_details: { email: 'other@example.com' } }), owner, NOW));
});

test('without both env vars nothing is sent', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls += 1; return { ok: true, status: 200 }; };
  assert.deepEqual(await ads.reportCompletedCheckout(session(), { env: { OPENAI_ADS_PIXEL_ID: 'x' }, fetchImpl }), { sent: false, reason: 'not_configured' });
  assert.equal(calls, 0);
});

test('send uses the pixel id, bearer key and retries with the same event id', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, init });
    return seen.length < 3 ? { ok: false, status: 503 } : { ok: true, status: 200 };
  };
  const result = await ads.reportCompletedCheckout(session(), { env: ENV, fetchImpl, nowMs: NOW, sleep: async () => {} });
  assert.equal(result.sent, true);
  assert.equal(result.attempts, 3);
  assert.equal(seen[0].url, 'https://bzr.openai.com/v1/events?pid=pix_test');
  assert.equal(seen[0].init.headers.Authorization, 'Bearer sk-test-not-real');
  const ids = seen.map((c) => JSON.parse(c.init.body).events[0].id);
  assert.deepEqual(new Set(ids), new Set(['cs_live_abc']));
});

test('a rejected request is not retried and a network failure never throws', async () => {
  let calls = 0;
  const rejected = await ads.reportCompletedCheckout(session(), { env: ENV, nowMs: NOW, sleep: async () => {}, fetchImpl: async () => { calls += 1; return { ok: false, status: 400 }; } });
  assert.equal(rejected.sent, false);
  assert.equal(calls, 1);
  const down = await ads.reportCompletedCheckout(session(), { env: ENV, nowMs: NOW, sleep: async () => {}, fetchImpl: async () => { throw new Error('boom'); } });
  assert.equal(down.sent, false);
  assert.ok(!JSON.stringify(down).includes('sk-test-not-real'));
});

test('validate_only is passed through for integration checks', async () => {
  let body;
  await ads.postEvents([ads.buildCapiEvent(session(), ENV, NOW)], { env: ENV, validateOnly: true, fetchImpl: async (_u, init) => { body = JSON.parse(init.body); return { ok: true, status: 200 }; } });
  assert.equal(body.validate_only, true);
});

test('pixel loader is empty without env or for synthetic browsers', () => {
  assert.match(ads.renderPixelLoader({}, 'Mozilla/5.0'), /off \*\//);
  assert.match(ads.renderPixelLoader({ OPENAI_ADS_PIXEL_ID: 'p' }, 'Mozilla/5.0'), /off \*\//);
  for (const ua of ['Mozilla/5.0 HeadlessChrome/120', 'Playwright/1.4', 'ThumbGateJourney/1']) {
    assert.match(ads.renderPixelLoader(ENV, ua), /off \*\//, ua);
  }
});

test('pixel loader parses, never embeds the API key and starts with consent off until stored yes', () => {
  const code = ads.renderPixelLoader(ENV, 'Mozilla/5.0 Safari');
  assert.ok(!code.includes('sk-test-not-real'));
  assert.ok(code.includes('"pix_test"'));
  new vm.Script(code);
  assert.ok(code.indexOf("oaiq('consent', true)") < code.indexOf("oaiq('init'"));
});

test('pixel loader runs: no OpenAI request before Allow, privacy signals win, banner only for ad clicks', () => {
  function run(pathname, search, stored, nav = {}) {
    const calls = [];
    const appended = [];
    const heads = [];
    const store = { tg_oai_consent: stored };
    const el = () => ({ style: {}, setAttribute() {}, appendChild() {}, addEventListener(_t, fn) { this.onclick = fn; }, remove() {} });
    const sandbox = {
      location: { pathname, search },
      navigator: nav,
      localStorage: { getItem: (k) => store[k] || null, setItem(k, v) { store[k] = v; } },
      sessionStorage: { getItem: () => null, setItem() {} },
      document: { head: { appendChild: (n) => heads.push(n) }, body: { appendChild: (n) => appended.push(n) }, createElement: el, addEventListener() {} },
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(ads.renderPixelLoader(ENV, 'Mozilla/5.0'), sandbox);
    const queued = () => (sandbox.oaiq && sandbox.oaiq.q ? sandbox.oaiq.q.map((a) => Array.from(a)) : []);
    return { queued, heads, appended, store, sandbox };
  }
  const offPage = run('/admin', '', undefined);
  assert.equal(offPage.queued().length, 0);
  assert.equal(offPage.heads.length, 0);

  const plain = run('/pricing', '', undefined);
  assert.equal(plain.heads.length, 0, 'no SDK request for an ordinary visitor');
  assert.equal(plain.queued().length, 0);
  assert.equal(plain.appended.length, 0);

  const adClick = run('/pricing', '?oppref=abc', undefined);
  assert.equal(adClick.appended.length, 1, 'banner shown');
  assert.equal(adClick.heads.length, 0, 'still no SDK request before Allow');
  assert.equal(adClick.queued().length, 0);

  const bar = adClick.appended[0];
  assert.ok(bar, 'banner node');

  const allowed = run('/pricing', '?oppref=abc', 'yes');
  assert.equal(allowed.heads.length, 1);
  assert.match(allowed.heads[0].src, /bzrcdn\.openai\.com\/sdk\/oaiq\.min\.js$/);
  assert.deepEqual(allowed.queued()[0], ['consent', true]);
  assert.equal(allowed.queued()[1][0], 'init');
  assert.equal(allowed.appended.length, 0);

  const declined = run('/pricing', '?oppref=abc', 'no');
  assert.equal(declined.heads.length, 0);
  assert.equal(declined.queued().length, 0);

  for (const nav of [{ globalPrivacyControl: true }, { doNotTrack: '1' }]) {
    const signalled = run('/pricing', '?oppref=abc', 'yes', nav);
    assert.equal(signalled.heads.length, 0, JSON.stringify(nav));
    assert.equal(signalled.queued().length, 0);
    assert.equal(signalled.appended.length, 0);
  }
});

test('verified live purchase fires subscription_created with the session id; interstitial form gets ad ids only after Allow', () => {
  function run(stored, cookie, buy) {
    const added = [];
    const sandbox = {
      location: { pathname: buy ? '/success' : '/checkout/pro', search: '', origin: 'https://thumbgate.ai' },
      navigator: {},
      localStorage: { getItem: () => stored || null, setItem() {} },
      sessionStorage: { getItem: () => null, setItem() {} },
      document: {
        cookie,
        head: { appendChild() {} },
        body: { appendChild() {} },
        createElement: () => ({ style: {}, setAttribute() {}, appendChild() {}, addEventListener() {}, remove() {} }),
        addEventListener() {},
      },
    };
    sandbox.window = sandbox;
    if (buy) sandbox.__tgOaiPurchase = buy;
    vm.createContext(sandbox);
    vm.runInContext(ads.renderPixelLoader(ENV, 'Mozilla/5.0'), sandbox);
    const form = { appendChild: (n) => added.push(n) };
    if (sandbox.tgOaiAddFields) sandbox.tgOaiAddFields(form);
    const queued = sandbox.oaiq && sandbox.oaiq.q ? sandbox.oaiq.q.map((a) => Array.from(a)) : [];
    return { queued, added };
  }
  const bought = run('yes', '', { id: 'cs_live_abcdefgh12345', plan: 'pro' });
  const sub = bought.queued.find((c) => c[1] === 'subscription_created');
  assert.ok(sub, 'purchase event queued');
  assert.equal(JSON.stringify(sub[2]), JSON.stringify({ type: 'plan_enrollment', plan_id: 'pro' }));
  assert.equal(JSON.stringify(sub[3]), JSON.stringify({ event_id: 'cs_live_abcdefgh12345' }));
  assert.equal(run(undefined, '', { id: 'cs_live_abcdefgh12345' }).queued.length, 0, 'no purchase before Allow');

  const withIds = run('yes', '__oppref=op1; __obref=ob1');
  assert.equal(
    JSON.stringify(Object.fromEntries(withIds.added.map((i) => [i.name, i.value]))),
    JSON.stringify({ oai_oppref: 'op1', oai_obref: 'ob1', oai_source_url: 'https://thumbgate.ai/checkout/pro' })
  );
  assert.equal(run(undefined, '__oppref=op1; __obref=ob1').added.length, 0, 'no ad ids before Allow');
});

test('server tags /success with the purchase only for a verified live session', () => {
  const { injectOpenAiAdsPixelScript } = require('../src/api/server').__test__;
  const page = '<html><body>ok</body></html>';
  const opts = { pathname: '/success', userAgent: 'Mozilla/5.0', env: ENV };
  const live = injectOpenAiAdsPixelScript(page, { ...opts, purchase: { id: 'cs_live_abcdefgh12345', plan: 'pro' } });
  assert.match(live, /__tgOaiPurchase=\{"id":"cs_live_abcdefgh12345","plan":"pro"\}/);
  assert.ok(!/__tgOaiPurchase/.test(injectOpenAiAdsPixelScript(page, { ...opts, purchase: { id: 'cs_test_abcdefgh12345' } })), 'test session never reported');
  assert.ok(!/__tgOaiPurchase/.test(injectOpenAiAdsPixelScript(page, { ...opts, purchase: null })), 'unverified page carries nothing');
  for (const purchase of [null, { id: 'cs_test_abcdefgh12345' }]) {
    assert.equal(injectOpenAiAdsPixelScript(page, { ...opts, purchase }), page, 'ineligible /success gets no loader at all');
  }
  assert.match(injectOpenAiAdsPixelScript(page, { ...opts, pathname: '/pricing' }), /openai-ads-pixel\.js/, 'other pages keep the loader');
  assert.ok(!/__tgOaiPurchase/.test(injectOpenAiAdsPixelScript(page, { ...opts, pathname: '/pricing', purchase: { id: 'cs_live_abcdefgh12345' } })));
});

test('CSP allows only the OpenAI measurement hosts', () => {
  const csp = SECURITY_HEADERS['Content-Security-Policy'];
  const directive = (name) => csp.split('; ').find((d) => d.startsWith(`${name} `));
  assert.match(directive('script-src'), /https:\/\/bzrcdn\.openai\.com/);
  assert.match(directive('connect-src'), /https:\/\/bzr\.openai\.com/);
  assert.match(directive('connect-src'), /https:\/\/bzrcdn\.openai\.com/);
});

test('the real server adds the loader tag only on ad pages, only when configured, never for synthetic agents', async () => {
  const os = require('node:os');
  const path = require('node:path');
  const fs = require('node:fs');
  const http = require('node:http');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-oaiads-'));
  process.env.THUMBGATE_FEEDBACK_DIR = dir;
  process.env.THUMBGATE_PROOF_DIR = dir;
  process.env.THUMBGATE_API_KEY = 'oaiads-test-key';
  process.env._TEST_API_KEYS_PATH = path.join(dir, 'api-keys.json');
  const { startServer } = require('../src/api/server');
  const started = await startServer({ port: 0, host: '127.0.0.1' });
  const server = started.server || started;
  const get = (p, ua) => new Promise((resolve, reject) => {
    http.get({ port: server.address().port, path: p, headers: { 'User-Agent': ua } }, (res) => {
      let body = ''; res.setEncoding('utf8'); res.on('data', (c) => { body += c; }); res.on('end', () => resolve({ res, body }));
    }).on('error', reject);
  });
  const browser = 'Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 Safari/605.1.15';
  const tag = '/js/openai-ads-pixel.js';
  try {
    delete process.env.OPENAI_ADS_PIXEL_ID; delete process.env.OPENAI_ADS_CAPI_KEY;
    assert.ok(!(await get('/pricing', browser)).body.includes(tag), 'unset env renders nothing');
    assert.match((await get(tag, browser)).body, /off \*\//);
    Object.assign(process.env, ENV);
    assert.ok((await get('/pricing', browser)).body.includes(tag), 'pricing has the tag');
    assert.ok(!(await get('/pricing', 'HeadlessChrome/120')).body.includes(tag), 'synthetic agent has none');
    assert.ok(!(await get('/privacy', browser)).body.includes(tag), 'other pages have none');
    const loader = await get(tag, browser);
    assert.match(loader.res.headers['content-type'], /javascript/);
    assert.ok(loader.body.includes('"pix_test"') && !loader.body.includes('sk-test-not-real'));
  } finally {
    delete process.env.OPENAI_ADS_PIXEL_ID; delete process.env.OPENAI_ADS_CAPI_KEY;
    await new Promise((resolve) => server.close(resolve));
  }
});
