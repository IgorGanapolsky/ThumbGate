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
  assert.equal(event.source_url, 'https://thumbgate.ai/pricing?oppref=opp123');
  assert.equal(event.oppref, 'opp123');
  assert.deepEqual(event.user, { obref: 'ob456' });
  assert.deepEqual(event.data, { type: 'plan_enrollment', plan_id: 'pro', amount: 1900, currency: 'USD' });
  assert.ok(Number.isInteger(event.timestamp_ms));
  const wire = JSON.stringify(event);
  for (const pii of ['buyer@example.com', 'Buyer Name', '5555550100']) assert.ok(!wire.includes(pii), pii);
});

test('obref and oppref are omitted when the visitor did not opt in', () => {
  const event = ads.buildCapiEvent(session({ metadata: { planId: 'pro' } }), ENV, NOW);
  assert.equal(event.oppref, undefined);
  assert.equal(event.user, undefined);
  assert.match(event.source_url, /^https:\/\/thumbgate\.ai\//);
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
  assert.ok(code.indexOf("oaiq('consent', stored === 'yes')") < code.indexOf("oaiq('init'"));
});

test('pixel loader runs: consent false before init, banner only for ad clicks, nothing off-page', () => {
  function run(pathname, search, stored) {
    const calls = [];
    const appended = [];
    const store = { tg_oai_consent: stored };
    const el = () => ({ style: {}, setAttribute() {}, appendChild() {}, addEventListener() {}, remove() {} });
    const sandbox = {
      location: { pathname, search },
      localStorage: { getItem: (k) => store[k] || null, setItem() {} },
      sessionStorage: { getItem: () => null, setItem() {} },
      document: { head: { appendChild() {} }, body: { appendChild: (n) => appended.push(n) }, createElement: el, addEventListener() {} },
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(ads.renderPixelLoader(ENV, 'Mozilla/5.0'), sandbox);
    if (sandbox.oaiq && sandbox.oaiq.q) for (const a of sandbox.oaiq.q) calls.push(Array.from(a));
    return { calls, banners: appended.length };
  }
  const offPage = run('/admin', '', undefined);
  assert.equal(offPage.calls.length, 0);
  const plain = run('/pricing', '', undefined);
  assert.deepEqual(plain.calls[0], ['consent', false]);
  assert.equal(plain.calls[1][0], 'init');
  assert.equal(plain.banners, 0);
  const adClick = run('/pricing', '?oppref=abc', undefined);
  assert.equal(adClick.banners, 1);
  const allowed = run('/pricing', '?oppref=abc', 'yes');
  assert.deepEqual(allowed.calls[0], ['consent', true]);
  assert.equal(allowed.banners, 0);
});

test('CSP allows only the OpenAI measurement hosts', () => {
  const csp = SECURITY_HEADERS['Content-Security-Policy'];
  const directive = (name) => csp.split('; ').find((d) => d.startsWith(`${name} `));
  assert.match(directive('script-src'), /https:\/\/bzrcdn\.openai\.com/);
  assert.match(directive('connect-src'), /https:\/\/bzr\.openai\.com/);
  assert.match(directive('connect-src'), /https:\/\/bzrcdn\.openai\.com/);
});

test('the real server adds the loader tag only on ad pages, only when configured, never for synthetic agents', async () => {
  if (process.env.CODEX_SANDBOX) return;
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
