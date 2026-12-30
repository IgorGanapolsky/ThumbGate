'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { __test__, createApiServer } = require('../src/api/server');

const {
  createRailwayFlagsClient,
  railwayFlags,
  renderPromoBannerHtml,
} = __test__;

function httpGet(port, urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: urlPath }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
  });
}

test('createRailwayFlagsClient falls back safely when unconfigured', async () => {
  const client = createRailwayFlagsClient({ env: {}, fetchImpl: () => { throw new Error('should not fetch'); } });
  const synced = await client.refresh();
  assert.equal(synced, false);
  assert.equal(client.getBoolean('pricing.kling_annual_cards', {}, true), true);
  assert.equal(client.getNumber('metrics.real_swr_ttl_ms', {}, 1800000), 1800000);
  assert.equal(client.getBoolean('ai.credits_beta_ui', { user_email: 'iganapolsky@gmail.com' }, false), false);
  assert.deepEqual(client.status(), {
    mode: 'fallback',
    configured: false,
    synced: false,
    flagCount: 0,
    lastSyncedAt: null,
    lastError: null,
  });
});

test('createRailwayFlagsClient syncs with project-access-token and evaluates rules + SHA-256 buckets', async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, headers: opts.headers, body: JSON.parse(opts.body) });
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          data: {
            signals: [
              {
                name: 'ai.credits_beta_ui',
                type: 'bool',
                default: false,
                version: 1,
                rules: [
                  {
                    id: 'owner-beta',
                    value: true,
                    when: { attr: 'user_email', op: 'eq', value: 'iganapolsky@gmail.com' },
                  },
                ],
              },
              {
                name: 'pricing.rollout_50',
                type: 'bool',
                default: false,
                version: 1,
                rules: [
                  {
                    id: 'half',
                    value: true,
                    when: { bucket: { attr: 'key', salt: 'pricing.rollout_50' }, op: 'lt', value: 0.5 },
                  },
                ],
              },
              {
                name: 'metrics.real_swr_ttl_ms',
                type: 'number',
                default: 900000,
                version: 1,
                rules: [],
              },
            ],
          },
        };
      },
    };
  };

  const client = createRailwayFlagsClient({
    env: { RAILWAY_TOKEN: 'proj-token-test' },
    fetchImpl,
  });
  const ok = await client.refresh();
  assert.equal(ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://backboard.railway.com/graphql/v2');
  assert.equal(calls[0].headers['project-access-token'], 'proj-token-test');
  assert.match(calls[0].body.query, /RailwaySignalsInferred/);

  assert.equal(client.getBoolean('ai.credits_beta_ui', { user_email: 'iganapolsky@gmail.com' }, false), true);
  assert.equal(client.getBoolean('ai.credits_beta_ui', { user_email: 'other@example.com' }, false), false);
  assert.equal(client.getNumber('metrics.real_swr_ttl_ms', {}, 1800000), 900000);

  let enabledCount = 0;
  for (let i = 0; i < 200; i += 1) {
    if (client.getBoolean('pricing.rollout_50', { key: `user-${i}` }, false)) enabledCount += 1;
  }
  assert.ok(enabledCount > 70 && enabledCount < 130, `expected ~50% bucket split, got ${enabledCount}/200`);
  assert.equal(client.status().mode, 'project-token');
  assert.equal(client.status().synced, true);
  assert.equal(client.status().flagCount, 3);
});

test('createRailwayFlagsClient supports RAILWAY_API_TOKEN with owner project:<id> and survives network errors', async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ headers: opts.headers, body: JSON.parse(opts.body) });
    return { ok: false, status: 503, async json() { return {}; } };
  };
  const client = createRailwayFlagsClient({
    env: { RAILWAY_API_TOKEN: 'acct-token', RAILWAY_PROJECT_ID: '268c7ecf-8ea6-4f98-8498-9ff282942b54' },
    fetchImpl,
  });
  const ok = await client.refresh();
  assert.equal(ok, false);
  assert.equal(calls[0].headers.Authorization, 'Bearer acct-token');
  assert.equal(calls[0].body.variables.owner, 'project:268c7ecf-8ea6-4f98-8498-9ff282942b54');
  assert.equal(client.status().mode, 'api-token');
  assert.equal(client.status().lastError, 'HTTP 503');
  assert.equal(client.getBoolean('pricing.kling_annual_cards', {}, true), true);
});

test('renderPromoBannerHtml escapes text and blocks unsafe href schemes', () => {
  assert.equal(renderPromoBannerHtml({ enabled: false, text: 'Hidden' }), '');
  const safe = renderPromoBannerHtml({
    enabled: true,
    label: 'Launch <New>',
    text: 'Save 35% <script>alert(1)</script>',
    href: 'javascript:alert(1)',
  });
  assert.match(safe, /data-railway-flag="launch\.promo_banner"/);
  assert.match(safe, /Launch &lt;New&gt;/);
  assert.match(safe, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(safe, /javascript:/);

  const withLink = renderPromoBannerHtml({
    enabled: true,
    label: 'New',
    text: 'Annual Pro live',
    href: '/checkout/pro?billing_cycle=annual',
  });
  assert.match(withLink, /href="\/checkout\/pro\?billing_cycle=annual"/);
});

test('HTTP server exposes /v1/flags, /health checks.featureFlags, and /pricing flag rendering', async () => {
  const prevAllowInsecure = process.env.THUMBGATE_ALLOW_INSECURE;
  process.env.THUMBGATE_ALLOW_INSECURE = 'true';
  const server = createApiServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    railwayFlags.seedForTests([
      {
        name: 'pricing.kling_annual_cards',
        type: 'bool',
        default: false,
        version: 1,
        rules: [],
      },
      {
        name: 'launch.promo_banner',
        type: 'json',
        default: { enabled: false, label: '', text: '', href: '' },
        version: 1,
        rules: [
          {
            id: 'us-banner',
            value: { enabled: true, label: 'Launch', text: 'Byron Acohido column is live', href: 'https://thumbgate.ai/install' },
            when: { attr: 'country', op: 'eq', value: 'US' },
          },
        ],
      },
      {
        name: 'ai.credits_beta_ui',
        type: 'bool',
        default: false,
        version: 1,
        rules: [
          { id: 'owner-beta', value: true, when: { attr: 'user_email', op: 'eq', value: 'iganapolsky@gmail.com' } },
        ],
      },
    ]);

    const flagsOwner = await httpGet(port, '/v1/flags?user_email=iganapolsky@gmail.com&country=US');
    assert.equal(flagsOwner.status, 200);
    const ownerJson = JSON.parse(flagsOwner.body);
    assert.equal(ownerJson.flags['ai.credits_beta_ui'], true);
    assert.equal(ownerJson.flags['pricing.kling_annual_cards'], false);
    assert.equal(ownerJson.flags['launch.promo_banner'].enabled, true);

    const flagsOther = await httpGet(port, '/v1/flags?user_email=dev@example.com&country=CA');
    assert.equal(JSON.parse(flagsOther.body).flags['ai.credits_beta_ui'], false);
    assert.equal(JSON.parse(flagsOther.body).flags['launch.promo_banner'].enabled, false);

    const health = await httpGet(port, '/health');
    const healthJson = JSON.parse(health.body);
    assert.ok(healthJson.checks && healthJson.checks.featureFlags, '/health must expose informational checks.featureFlags');
    assert.equal(healthJson.checks.featureFlags.flagCount, 3);

    const pricingUs = await httpGet(port, '/pricing?country=US');
    assert.equal(pricingUs.status, 200);
    assert.match(pricingUs.body, /data-flag-kling-cards="off"/);
    assert.match(pricingUs.body, /id="pro-annual" hidden aria-hidden="true"/);
    assert.match(pricingUs.body, /body\[data-flag-kling-cards="off"\] #pro-annual.*display:none!important/);
    assert.match(pricingUs.body, /data-railway-flag="launch\.promo_banner"/);
    assert.match(pricingUs.body, /Byron Acohido column is live/);

    const pricingCa = await httpGet(port, '/pricing?country=CA');
    assert.equal(pricingCa.status, 200);
    assert.doesNotMatch(pricingCa.body, /data-railway-flag="launch\.promo_banner"/);
    assert.doesNotMatch(pricingCa.body, /Byron Acohido column is live/);

    railwayFlags.seedForTests([
      { name: 'pricing.kling_annual_cards', type: 'bool', default: true, version: 2, rules: [] },
    ]);
    const pricingEnabled = await httpGet(port, '/pricing');
    assert.equal(pricingEnabled.status, 200);
    assert.doesNotMatch(pricingEnabled.body, /data-flag-kling-cards="off"/);
    assert.doesNotMatch(pricingEnabled.body, /id="pro-annual" hidden/);
  } finally {
    railwayFlags.seedForTests([]);
    if (prevAllowInsecure === undefined) delete process.env.THUMBGATE_ALLOW_INSECURE;
    else process.env.THUMBGATE_ALLOW_INSECURE = prevAllowInsecure;
    await new Promise((resolve) => server.close(resolve));
  }
});
