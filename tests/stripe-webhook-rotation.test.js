'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const {
  DEFAULT_ENDPOINT_URL,
  LEGACY_ENDPOINT_URLS,
  REQUIRED_EVENTS,
  assertLiveStripeKey,
  auditStripeWebhookEndpoints,
  createWebhookEndpoint,
  deleteWebhookEndpoint,
  disableLegacyWebhookEndpoints,
  disableWebhookEndpoint,
  encodeForm,
  findDeletableDisabledEndpoints,
  findLegacyEnabledEndpoints,
  findSameUrlEndpoints,
  getSecretUpdatedAt,
  listWebhookEndpoints,
  normalizeUrl,
  redact,
  resolveGhBinary,
  resolveRequireLiveStripeKey,
  rotateStripeWebhookSecret,
  runGh,
  setGithubSecret,
  setGithubVariable,
  stripeRequest,
} = require('../scripts/rotate-stripe-webhook-secret');

function withEnv(name, value, fn) {
  const original = process.env[name];
  const restore = () => {
    if (original === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = original;
    }
  };
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }

  let result;
  try {
    result = fn();
  } catch (err) {
    restore();
    throw err;
  }
  if (result && typeof result.then === 'function') {
    return result.finally(restore);
  }
  restore();
  return result;
}

function createStripeRequestMock(responses) {
  const calls = [];
  const queue = [...responses];
  const request = (options, onResponse) => {
    const req = new EventEmitter();
    req.end = (payload) => {
      calls.push({ options, payload });
      const response = queue.shift();
      if (response.error) {
        req.emit('error', response.error);
        return;
      }
      const res = new EventEmitter();
      res.statusCode = response.statusCode || 200;
      res.setEncoding = () => {};
      onResponse(res);
      if (response.body !== undefined) {
        res.emit('data', response.body);
      }
      res.emit('end');
    };
    return req;
  };

  return { calls, request };
}

test('stripe webhook rotation form encoding keeps array fields compatible with Stripe', () => {
  const encoded = encodeForm({
    url: DEFAULT_ENDPOINT_URL,
    enabled_events: REQUIRED_EVENTS,
    description: 'ThumbGate billing webhook',
  });

  assert.match(encoded, /url=https%3A%2F%2Fthumbgate-production\.up\.railway\.app%2Fv1%2Fbilling%2Fwebhook/);
  assert.match(encoded, /enabled_events%5B%5D=checkout\.session\.completed/);
  assert.match(encoded, /enabled_events%5B%5D=customer\.subscription\.created/);
  assert.match(encoded, /enabled_events%5B%5D=customer\.subscription\.updated/);
  assert.match(encoded, /enabled_events%5B%5D=customer\.subscription\.deleted/);
  assert.match(encoded, /description=ThumbGate%20billing%20webhook/);
});

test('stripe webhook rotation refuses non-live keys by default', () => {
  assert.doesNotThrow(() => assertLiveStripeKey('sk_live_example'));
  assert.doesNotThrow(() => assertLiveStripeKey('rk_live_example'));
  assert.throws(() => assertLiveStripeKey(''), /STRIPE_SECRET_KEY is required/);
  assert.throws(() => assertLiveStripeKey('sk_test_example'), /non-live Stripe key/);
  assert.doesNotThrow(() => assertLiveStripeKey('sk_test_example', false));
});

test('stripe webhook rotation finds enabled endpoints for the exact billing URL only', () => {
  const endpoints = [
    { id: 'we_keep', url: DEFAULT_ENDPOINT_URL, status: 'enabled' },
    { id: 'we_disabled', url: DEFAULT_ENDPOINT_URL, status: 'disabled' },
    { id: 'we_other', url: 'https://example.com/webhook', status: 'enabled' },
    { id: 'we_new', url: DEFAULT_ENDPOINT_URL, status: 'enabled' },
  ];

  assert.deepEqual(
    findSameUrlEndpoints(endpoints, DEFAULT_ENDPOINT_URL, 'we_new').map((endpoint) => endpoint.id),
    ['we_keep'],
  );
});

test('stripe webhook audit detects enabled legacy rlhf-feedback-loop endpoints', () => {
  const endpoints = [
    { id: 'we_current', url: DEFAULT_ENDPOINT_URL, status: 'enabled' },
    { id: 'we_dead', url: LEGACY_ENDPOINT_URLS[0], status: 'enabled' },
    { id: 'we_dead_disabled', url: LEGACY_ENDPOINT_URLS[1], status: 'disabled' },
    { id: 'we_other', url: 'https://example.com/webhook', status: 'enabled' },
  ];

  assert.deepEqual(
    findLegacyEnabledEndpoints(endpoints).map((endpoint) => endpoint.id),
    ['we_dead'],
  );
});

test('stripe webhook rotation redacts secret material from errors', () => {
  assert.equal(redact('failed with sk_live_abc123 and whsec_def456'), 'failed with [REDACTED] and [REDACTED]');
});

test('stripe webhook rotation resolves live-key policy from options before env', () => {
  assert.equal(withEnv('REQUIRE_LIVE_STRIPE_KEY', undefined, () => resolveRequireLiveStripeKey({})), true);
  assert.equal(withEnv('REQUIRE_LIVE_STRIPE_KEY', 'false', () => resolveRequireLiveStripeKey({})), false);
  assert.equal(withEnv('REQUIRE_LIVE_STRIPE_KEY', 'true', () => resolveRequireLiveStripeKey({})), true);
  assert.equal(withEnv('REQUIRE_LIVE_STRIPE_KEY', 'false', () => resolveRequireLiveStripeKey({ requireLive: true })), true);
});

test('stripe webhook rotation resolves gh from fixed executable paths only', () => {
  const visited = [];
  const accessSync = (candidate, mode) => {
    visited.push([candidate, mode]);
    if (candidate !== '/usr/local/bin/gh') {
      throw new Error('missing');
    }
  };

  assert.equal(resolveGhBinary({ accessSync }), '/usr/local/bin/gh');
  assert.deepEqual(visited.map(([candidate]) => candidate), ['/usr/bin/gh', '/usr/local/bin/gh']);
  assert.throws(
    () => resolveGhBinary({ accessSync: () => { throw new Error('missing'); }, candidates: ['/fixed/gh'] }),
    /Unable to locate GH CLI/
  );
});

test('stripe webhook rotation gh wrapper injects token and redacts failures', () => {
  const calls = [];
  const stdout = runGh(['api', 'repos/example/actions/secrets/STRIPE_SECRET_KEY'], {
    ghBinary: '/usr/bin/gh',
    token: 'ghs_example',
    spawnSyncImpl: (binary, args, options) => {
      calls.push({ binary, args, options });
      return { status: 0, stdout: 'ok\n', stderr: '' };
    },
  });

  assert.equal(stdout, 'ok');
  assert.equal(calls[0].binary, '/usr/bin/gh');
  assert.equal(calls[0].options.env.GH_TOKEN, 'ghs_example');

  assert.throws(
    () => runGh(['secret', 'set', 'STRIPE_WEBHOOK_SECRET'], {
      ghBinary: '/usr/bin/gh',
      spawnSyncImpl: () => ({ status: 1, stdout: '', stderr: 'bad whsec_secret sk_live_secret' }),
    }),
    /bad \[REDACTED\] \[REDACTED\]/
  );
});

test('stripe webhook rotation GitHub helpers delegate to the gh runner', () => {
  const calls = [];
  const runner = (args, options) => {
    calls.push({ args, options });
    return '2026-03-30T19:16:21Z';
  };

  assert.equal(
    getSecretUpdatedAt({
      repo: 'IgorGanapolsky/ThumbGate',
      token: 'ghs_example',
      secretName: 'STRIPE_SECRET_KEY',
      runner,
    }),
    '2026-03-30T19:16:21Z'
  );
  setGithubSecret({
    repo: 'IgorGanapolsky/ThumbGate',
    token: 'ghs_example',
    name: 'STRIPE_WEBHOOK_SECRET',
    value: 'whsec_new',
    runner,
  });
  setGithubVariable({
    repo: 'IgorGanapolsky/ThumbGate',
    token: 'ghs_example',
    name: 'STRIPE_WEBHOOK_SECRET_ROTATED_AT',
    value: '2026-04-13T16:00:00.000Z',
    runner,
  });

  assert.deepEqual(calls.map((call) => call.args[0]), ['api', 'secret', 'variable']);
  assert.equal(calls[1].options.input, 'whsec_new');
});

test('stripe webhook rotation Stripe request handles success, API errors, non-JSON, and network errors', async () => {
  const success = createStripeRequestMock([
    { statusCode: 200, body: JSON.stringify({ ok: true }) },
  ]);
  assert.deepEqual(
    await stripeRequest({
      method: 'POST',
      path: '/v1/test',
      apiKey: 'sk_test_example',
      body: { enabled_events: REQUIRED_EVENTS },
      request: success.request,
    }),
    { ok: true }
  );
  assert.equal(success.calls[0].options.hostname, 'api.stripe.com');
  assert.match(success.calls[0].payload, /enabled_events%5B%5D=checkout\.session\.completed/);

  const apiError = createStripeRequestMock([
    { statusCode: 400, body: JSON.stringify({ error: { message: 'bad sk_live_secret' } }) },
  ]);
  await assert.rejects(
    () => stripeRequest({ path: '/v1/fail', apiKey: 'sk_test_example', request: apiError.request }),
    /bad \[REDACTED\]/
  );

  const nonJson = createStripeRequestMock([
    { statusCode: 200, body: 'not json whsec_secret' },
  ]);
  await assert.rejects(
    () => stripeRequest({ path: '/v1/non-json', apiKey: 'sk_test_example', request: nonJson.request }),
    /non-JSON response \(200\): not json \[REDACTED\]/
  );

  const network = createStripeRequestMock([{ error: new Error('socket closed') }]);
  await assert.rejects(
    () => stripeRequest({ path: '/v1/network', apiKey: 'sk_test_example', request: network.request }),
    /socket closed/
  );
});

test('stripe webhook rotation Stripe helpers paginate, create, and disable endpoints', async () => {
  const listCalls = [];
  const pages = [
    { data: [{ id: 'we_1' }], has_more: true },
    { data: [{ id: 'we_2' }], has_more: false },
  ];
  const listed = await listWebhookEndpoints('sk_test_example', {
    stripeRequest: async (request) => {
      listCalls.push(request.path);
      return pages.shift();
    },
  });
  assert.deepEqual(listed.map((endpoint) => endpoint.id), ['we_1', 'we_2']);
  assert.equal(listCalls[1], '/v1/webhook_endpoints?limit=100&starting_after=we_1');

  const created = await createWebhookEndpoint({
    apiKey: 'sk_test_example',
    endpointUrl: DEFAULT_ENDPOINT_URL,
    timestamp: '2026-04-13T16:00:00.000Z',
    stripeRequest: async (request) => {
      assert.equal(request.method, 'POST');
      assert.equal(request.path, '/v1/webhook_endpoints');
      assert.deepEqual(request.body.enabled_events, REQUIRED_EVENTS);
      return { id: 'we_new', secret: 'whsec_new' };
    },
  });
  assert.equal(created.id, 'we_new');

  await assert.rejects(
    () => createWebhookEndpoint({
      apiKey: 'sk_test_example',
      endpointUrl: DEFAULT_ENDPOINT_URL,
      timestamp: '2026-04-13T16:00:00.000Z',
      stripeRequest: async () => ({ id: 'we_new' }),
    }),
    /did not return both id and signing secret/
  );

  const disabled = await disableWebhookEndpoint({
    apiKey: 'sk_test_example',
    endpointId: 'we_old/unsafe',
    stripeRequest: async (request) => {
      assert.equal(request.path, '/v1/webhook_endpoints/we_old%2Funsafe');
      assert.deepEqual(request.body, { disabled: true });
      return { id: 'we_old/unsafe', status: 'disabled' };
    },
  });
  assert.equal(disabled.status, 'disabled');
});

test('stripe webhook audit reports healthy only when current endpoint is enabled and legacy endpoints are disabled', async () => {
  const healthy = await auditStripeWebhookEndpoints({
    stripeKey: 'sk_test_example',
    requireLive: false,
    listWebhookEndpoints: async () => [
      { id: 'we_current', url: DEFAULT_ENDPOINT_URL, status: 'enabled', enabled_events: REQUIRED_EVENTS },
      { id: 'we_dead_disabled', url: LEGACY_ENDPOINT_URLS[0], status: 'disabled' },
    ],
  });

  assert.equal(healthy.healthy, true);
  assert.deepEqual(healthy.currentEnabledEndpoints.map((endpoint) => endpoint.id), ['we_current']);
  assert.deepEqual(healthy.legacyEnabledEndpoints, []);

  const unhealthy = await auditStripeWebhookEndpoints({
    stripeKey: 'sk_test_example',
    requireLive: false,
    listWebhookEndpoints: async () => [
      { id: 'we_current', url: DEFAULT_ENDPOINT_URL, status: 'enabled' },
      { id: 'we_dead', url: LEGACY_ENDPOINT_URLS[0], status: 'enabled' },
    ],
  });

  assert.equal(unhealthy.healthy, false);
  assert.deepEqual(unhealthy.legacyEnabledEndpoints.map((endpoint) => endpoint.id), ['we_dead']);
});

test('stripe webhook legacy cleanup disables only stale live endpoints', async () => {
  const disabled = [];
  const result = await disableLegacyWebhookEndpoints({
    stripeKey: 'sk_live_example',
    listWebhookEndpoints: async () => [
      { id: 'we_current', url: DEFAULT_ENDPOINT_URL, status: 'enabled' },
      { id: 'we_dead', url: LEGACY_ENDPOINT_URLS[0], status: 'enabled' },
      { id: 'we_dead_disabled', url: LEGACY_ENDPOINT_URLS[1], status: 'disabled' },
      { id: 'we_other', url: 'https://example.com/webhook', status: 'enabled' },
    ],
    disableWebhookEndpoint: async ({ endpointId }) => {
      disabled.push(endpointId);
      return { id: endpointId, status: 'disabled' };
    },
  });

  assert.equal(result.dryRun, false);
  assert.equal(result.legacyEnabledCountBefore, 1);
  assert.deepEqual(result.disabledEndpointIds, ['we_dead']);
  assert.deepEqual(disabled, ['we_dead']);
});

test('stripe webhook legacy cleanup supports dry run without side effects', async () => {
  const result = await disableLegacyWebhookEndpoints({
    stripeKey: 'sk_test_example',
    requireLive: false,
    dryRun: true,
    listWebhookEndpoints: async () => [
      { id: 'we_dead', url: LEGACY_ENDPOINT_URLS[0], status: 'enabled' },
    ],
    disableWebhookEndpoint: async () => {
      throw new Error('should not disable in dry run');
    },
  });

  assert.equal(result.dryRun, true);
  assert.deepEqual(result.legacyEnabledEndpoints.map((endpoint) => endpoint.id), ['we_dead']);
  assert.deepEqual(result.disabledEndpointIds, []);
});

test('stripe webhook rotation dry run reports matching endpoints without GitHub writes', async () => {
  const result = await rotateStripeWebhookSecret({
    repo: 'IgorGanapolsky/ThumbGate',
    stripeKey: 'sk_test_example',
    requireLive: false,
    dryRun: true,
    listWebhookEndpoints: async () => [
      { id: 'we_keep', url: DEFAULT_ENDPOINT_URL, status: 'enabled' },
      { id: 'we_disabled', url: DEFAULT_ENDPOINT_URL, status: 'disabled' },
      { id: 'we_other', url: 'https://example.com/webhook', status: 'enabled' },
    ],
  });

  assert.deepEqual(result, {
    dryRun: true,
    endpointUrl: DEFAULT_ENDPOINT_URL,
    totalEndpoints: 3,
    capRemaining: 13,
    matchingEnabledEndpoints: ['we_keep'],
    legacyEnabledEndpointIds: [],
    wouldDeleteEndpointIds: ['we_disabled'],
    unrelatedEndpointIds: ['we_other'],
    requiredEvents: REQUIRED_EVENTS,
  });
});

test('stripe webhook rotation creates a new endpoint, stores secret metadata, and disables old endpoints', async () => {
  const githubCalls = [];
  const disabled = [];

  const result = await rotateStripeWebhookSecret({
    repo: 'IgorGanapolsky/ThumbGate',
    stripeKey: 'sk_live_example',
    githubToken: 'ghs_example',
    timestamp: '2026-04-13T16:00:00.000Z',
    listWebhookEndpoints: async () => [
      { id: 'we_old', url: DEFAULT_ENDPOINT_URL, status: 'enabled' },
      { id: 'we_disabled', url: DEFAULT_ENDPOINT_URL, status: 'disabled' },
    ],
    createWebhookEndpoint: async ({ apiKey, endpointUrl, timestamp }) => {
      assert.equal(apiKey, 'sk_live_example');
      assert.equal(endpointUrl, DEFAULT_ENDPOINT_URL);
      assert.equal(timestamp, '2026-04-13T16:00:00.000Z');
      return { id: 'we_new', secret: 'whsec_new' };
    },
    disableWebhookEndpoint: async ({ endpointId }) => {
      disabled.push(endpointId);
      return { id: endpointId, status: 'disabled' };
    },
    deleteWebhookEndpoint: async ({ endpointId }) => {
      disabled.push(`deleted:${endpointId}`);
      return { id: endpointId, deleted: true };
    },
    setGithubSecret: (call) => githubCalls.push({ type: 'secret', ...call }),
    setGithubVariable: (call) => githubCalls.push({ type: 'variable', ...call }),
    getSecretUpdatedAt: (call) => {
      githubCalls.push({ type: 'getSecret', ...call });
      return '2026-03-30T19:16:21Z';
    },
  });

  assert.equal(result.dryRun, false);
  assert.equal(result.newEndpointId, 'we_new');
  assert.deepEqual(result.disabledEndpointIds, ['we_old']);
  assert.equal(result.stripeSecretKeyRotatedAt, undefined);
  assert.deepEqual(disabled, ['deleted:we_disabled', 'we_old']);
  assert.deepEqual(result.deletedEndpointIds, ['we_disabled']);
  assert.deepEqual(githubCalls.map((call) => `${call.type}:${call.name || call.secretName}`), [
    'getSecret:STRIPE_WEBHOOK_SECRET',
    'secret:STRIPE_WEBHOOK_SECRET',
    'variable:STRIPE_WEBHOOK_SECRET_ROTATED_AT',
  ]);
  // Webhook rotation must never read STRIPE_SECRET_KEY or overwrite STRIPE_SECRET_KEY_ROTATED_AT.
  assert.equal(githubCalls.some((call) => call.secretName === 'STRIPE_SECRET_KEY'), false);
  assert.equal(githubCalls.some((call) => call.name === 'STRIPE_SECRET_KEY_ROTATED_AT'), false);
});

test('stripe webhook rotation validates required repo and GitHub token before side effects', async () => {
  await assert.rejects(
    () => rotateStripeWebhookSecret({
      stripeKey: 'sk_live_example',
      repo: '',
      listWebhookEndpoints: async () => {
        throw new Error('should not list endpoints');
      },
    }),
    /GITHUB_REPOSITORY is required/
  );

  await assert.rejects(
    () => rotateStripeWebhookSecret({
      stripeKey: 'sk_live_example',
      repo: 'IgorGanapolsky/ThumbGate',
      listWebhookEndpoints: async () => {
        throw new Error('should not list endpoints');
      },
    }),
    /THUMBGATE_MAINTENANCE_GH_TOKEN is required/
  );
});

test('stripe webhook rotation deletes only disabled ThumbGate/legacy endpoints, before creating the new one', async () => {
  const order = [];
  const result = await rotateStripeWebhookSecret({
    repo: 'IgorGanapolsky/ThumbGate',
    stripeKey: 'sk_live_example',
    githubToken: 'ghs_example',
    timestamp: '2026-12-19T03:40:00.000Z',
    listWebhookEndpoints: async () => [
      { id: 'we_live', url: DEFAULT_ENDPOINT_URL, status: 'enabled' },
      { id: 'we_old_disabled', url: `${DEFAULT_ENDPOINT_URL}/`, status: 'disabled' },
      { id: 'we_legacy_disabled', url: LEGACY_ENDPOINT_URLS[0], status: 'disabled' },
      { id: 'we_legacy_disabled_2', url: LEGACY_ENDPOINT_URLS[1], status: 'disabled' },
      { id: 'we_legacy_enabled', url: LEGACY_ENDPOINT_URLS[0], status: 'enabled' },
      { id: 'we_unrelated_disabled', url: 'https://example.com/webhook', status: 'disabled' },
      { id: 'we_grok_enabled', url: 'https://grok.com/connectors/v1/stripe-webhook/acct_x', status: 'enabled' },
      { id: 'we_no_status', url: DEFAULT_ENDPOINT_URL },
    ],
    deleteWebhookEndpoint: async ({ endpointId }) => {
      order.push(`delete:${endpointId}`);
      return { id: endpointId, deleted: true };
    },
    createWebhookEndpoint: async () => {
      order.push('create');
      return { id: 'we_new', secret: 'whsec_new' };
    },
    disableWebhookEndpoint: async ({ endpointId }) => {
      order.push(`disable:${endpointId}`);
      return { id: endpointId, status: 'disabled' };
    },
    getSecretUpdatedAt: () => '2026-12-01T00:00:00Z',
    setGithubSecret: () => {},
    setGithubVariable: () => {},
  });

  assert.deepEqual(result.deletedEndpointIds.sort(), ['we_legacy_disabled', 'we_legacy_disabled_2', 'we_old_disabled']);
  const createIndex = order.indexOf('create');
  for (const id of ['we_old_disabled', 'we_legacy_disabled', 'we_legacy_disabled_2']) {
    const i = order.indexOf(`delete:${id}`);
    assert.ok(i >= 0 && i < createIndex, `${id} deleted before create`);
  }
  const deletedIds = order.filter((x) => x.startsWith('delete:')).map((x) => x.slice(7));
  for (const id of ['we_live', 'we_legacy_enabled', 'we_unrelated_disabled', 'we_grok_enabled', 'we_no_status', 'we_new']) {
    assert.equal(deletedIds.includes(id), false, `${id} must never be deleted`);
  }
});

test('stripe webhook rotation dry run lists would-delete ids and makes zero DELETE calls', async () => {
  let deletes = 0;
  const result = await rotateStripeWebhookSecret({
    repo: 'IgorGanapolsky/ThumbGate',
    stripeKey: 'sk_test_example',
    requireLive: false,
    dryRun: true,
    listWebhookEndpoints: async () => [
      { id: 'we_live', url: DEFAULT_ENDPOINT_URL, status: 'enabled' },
      { id: 'we_old_disabled', url: DEFAULT_ENDPOINT_URL, status: 'disabled' },
      { id: 'we_legacy_disabled', url: LEGACY_ENDPOINT_URLS[0], status: 'disabled' },
      { id: 'we_unrelated_disabled', url: 'https://example.com/webhook', status: 'disabled' },
    ],
    deleteWebhookEndpoint: async () => {
      deletes += 1;
      throw new Error('dry run must not DELETE');
    },
    createWebhookEndpoint: async () => {
      throw new Error('dry run must not create');
    },
  });
  assert.equal(deletes, 0);
  assert.deepEqual(result.wouldDeleteEndpointIds, ['we_old_disabled', 'we_legacy_disabled']);
});

test('normalizeUrl and findDeletableDisabledEndpoints handle case, slashes, queries, malformed strings, and legacy regex hosts', () => {
  assert.equal(normalizeUrl('  HTTPS://ThumbGate-Production.UP.Railway.App/v1/billing/webhook///?a=1 '), 'https://thumbgate-production.up.railway.app/v1/billing/webhook?a=1');
  assert.equal(normalizeUrl('not a url///'), 'not a url');
  assert.equal(normalizeUrl(null), '');

  const deletable = findDeletableDisabledEndpoints([
    { id: 'we_norm', url: 'HTTPS://THUMBGATE-PRODUCTION.UP.RAILWAY.APP/v1/billing/webhook/', status: 'disabled' },
    { id: 'we_legacy_re', url: 'https://staging.rlhf-feedback-loop-extra.up.railway.app/v1/billing/webhook', status: 'disabled' },
    { id: 'we_enabled', url: DEFAULT_ENDPOINT_URL, status: 'enabled' },
    { id: 'we_other', url: 'https://thirdparty.example.com/webhook', status: 'disabled' },
  ]);
  assert.deepEqual(deletable.map((e) => e.id), ['we_norm', 'we_legacy_re']);
  assert.deepEqual(
    findSameUrlEndpoints([{ id: 'we_up', url: 'HTTPS://THUMBGATE-PRODUCTION.UP.RAILWAY.APP/v1/billing/webhook/', status: 'enabled' }], DEFAULT_ENDPOINT_URL).map((e) => e.id),
    ['we_up']
  );
});

test('deleteWebhookEndpoint sends bodyless DELETE without Content-Type and stripeRequest redacts network errors', async () => {
  const { calls, request } = createStripeRequestMock([
    { statusCode: 200, body: JSON.stringify({ id: 'we_1/2', deleted: true }) },
    { error: new Error(`socket failed for ${['sk', 'live', 'neterr123'].join('_')} and ${['ghp', 'token123456'].join('_')}`) },
  ]);
  const res = await deleteWebhookEndpoint({
    apiKey: ['sk', 'live', 'example'].join('_'),
    endpointId: 'we_1/2',
    stripeRequest: (opts) => stripeRequest({ ...opts, request }),
  });
  assert.equal(res.deleted, true);
  assert.equal(calls[0].options.method, 'DELETE');
  assert.equal(calls[0].options.path, '/v1/webhook_endpoints/we_1%2F2');
  assert.equal(Object.hasOwn(calls[0].options.headers, 'Content-Type'), false);
  assert.equal(Object.hasOwn(calls[0].options.headers, 'Content-Length'), false);

  await assert.rejects(
    () => stripeRequest({ method: 'DELETE', path: '/v1/webhook_endpoints/we_x', apiKey: 'k', request }),
    (err) => !err.message.includes('neterr123') && !err.message.includes('token123456') && err.message.includes('[REDACTED]')
  );
  assert.equal(redact(`err ${['ghs', 'abc12345'].join('_')} ${['github', 'pat', 'xyz98765'].join('_')}`), 'err [REDACTED] [REDACTED]');
});

test('rotateStripeWebhookSecret treats 404 delete as idempotent, aborts on non-404 delete failure, and rolls back new endpoint if GitHub secret update fails', async () => {
  // 1. 404 during disabled pruning continues cleanly
  const ok404 = await rotateStripeWebhookSecret({
    repo: 'IgorGanapolsky/ThumbGate',
    stripeKey: ['sk', 'live', 'example'].join('_'),
    githubToken: ['ghs', 'example'].join('_'),
    listWebhookEndpoints: async () => [
      { id: 'we_gone', url: DEFAULT_ENDPOINT_URL, status: 'disabled' },
      { id: 'we_live', url: DEFAULT_ENDPOINT_URL, status: 'enabled' },
    ],
    deleteWebhookEndpoint: async () => {
      const err = new Error('Stripe API DELETE failed (404): No such webhook endpoint');
      err.statusCode = 404;
      throw err;
    },
    createWebhookEndpoint: async () => ({ id: 'we_new', secret: ['whsec', 'new'].join('_') }),
    disableWebhookEndpoint: async () => ({ id: 'we_live', status: 'disabled' }),
    getSecretUpdatedAt: () => '2026-12-01T00:00:00Z',
    setGithubSecret: () => {},
    setGithubVariable: () => {},
  });
  assert.deepEqual(ok404.deletedEndpointIds, []);
  assert.equal(ok404.newEndpointId, 'we_new');

  // 2. Non-404 mid-loop DELETE aborts before createWebhookEndpoint
  let created = false;
  await assert.rejects(() => rotateStripeWebhookSecret({
    repo: 'IgorGanapolsky/ThumbGate',
    stripeKey: ['sk', 'live', 'example'].join('_'),
    githubToken: ['ghs', 'example'].join('_'),
    listWebhookEndpoints: async () => [
      { id: 'we_old', url: DEFAULT_ENDPOINT_URL, status: 'disabled' },
    ],
    deleteWebhookEndpoint: async () => {
      const err = new Error('Stripe API DELETE failed (500): upstream');
      err.statusCode = 500;
      throw err;
    },
    createWebhookEndpoint: async () => { created = true; return { id: 'we_new', secret: ['whsec', 'new'].join('_') }; },
    getSecretUpdatedAt: () => '2026-12-01T00:00:00Z',
    setGithubSecret: () => {},
    setGithubVariable: () => {},
  }), /500/);
  assert.equal(created, false);

  // 3. Post-create GitHub secret failure rolls back newly created endpoint when updated_at is proven unchanged
  const rolledBack = [];
  const disabled = [];
  await assert.rejects(() => rotateStripeWebhookSecret({
    repo: 'IgorGanapolsky/ThumbGate',
    stripeKey: ['sk', 'live', 'example'].join('_'),
    githubToken: ['ghs', 'example'].join('_'),
    listWebhookEndpoints: async () => [{ id: 'we_live', url: DEFAULT_ENDPOINT_URL, status: 'enabled' }],
    deleteWebhookEndpoint: async ({ endpointId }) => { rolledBack.push(endpointId); return { deleted: true }; },
    createWebhookEndpoint: async () => ({ id: 'we_orphan', secret: ['whsec', 'lost'].join('_') }),
    disableWebhookEndpoint: async ({ endpointId }) => { disabled.push(endpointId); return { status: 'disabled' }; },
    getSecretUpdatedAt: () => '2026-12-01T00:00:00Z',
    setGithubSecret: () => { throw new Error('gh secret set failed'); },
    setGithubVariable: () => {},
  }), /gh secret set failed/);
  assert.deepEqual(rolledBack, ['we_orphan']);
  assert.deepEqual(disabled, []);

  // 3b. Double rollback failure (both delete and disable throw) surfaces orphanedEndpointId + CRITICAL diagnostics
  await assert.rejects(() => rotateStripeWebhookSecret({
    repo: 'IgorGanapolsky/ThumbGate',
    stripeKey: ['sk', 'live', 'example'].join('_'),
    githubToken: ['ghs', 'example'].join('_'),
    listWebhookEndpoints: async () => [{ id: 'we_live', url: DEFAULT_ENDPOINT_URL, status: 'enabled' }],
    deleteWebhookEndpoint: async () => { throw new Error('delete 500'); },
    disableWebhookEndpoint: async () => { throw new Error('disable 500'); },
    createWebhookEndpoint: async () => ({ id: 'we_orphan_crit', secret: ['whsec', 'lost2'].join('_') }),
    getSecretUpdatedAt: () => '2026-12-01T00:00:00Z',
    setGithubSecret: async () => { throw new Error('gh secret failed'); },
    setGithubVariable: async () => {},
  }), (err) => err.orphanedEndpointId === 'we_orphan_crit' && /CRITICAL: rollback failed/.test(err.message));

  const {
    DEFAULT_REQUEST_TIMEOUT_MS,
    STRIPE_ENDPOINT_CAP,
    isLegacyEndpointUrl,
    isNotFoundError,
    summarizeWebhookEndpoints,
  } = require('../scripts/rotate-stripe-webhook-secret');
  assert.equal(DEFAULT_REQUEST_TIMEOUT_MS, 15_000);
  assert.equal(STRIPE_ENDPOINT_CAP, 16);
  // Hostile query-string or unrelated org domain must NEVER match legacy regex
  assert.equal(isLegacyEndpointUrl('https://partner.example.com/hook?origin=https://rlhf-feedback-loop.example.com'), false);
  assert.equal(isLegacyEndpointUrl('https://rlhf-feedback-loop.unrelated-org.com/webhook'), false);
  // Real Railway and both Cloud Run formats (region & .a.run.app) MUST match
  assert.equal(isLegacyEndpointUrl('https://staging.rlhf-feedback-loop-extra.up.railway.app/v1/billing/webhook'), true);
  assert.equal(isLegacyEndpointUrl('https://rlhf-feedback-loop-999999.us-east1.run.app/v1/billing/webhook'), true);
  assert.equal(isLegacyEndpointUrl('https://rlhf-feedback-loop-abc123-uc.a.run.app/v1/billing/webhook'), true);
  // 5xx error mentioning "(404)" in body must NOT be misclassified as 404
  assert.equal(isNotFoundError(Object.assign(new Error('upstream (404)'), { statusCode: 500 })), false);
  assert.equal(isNotFoundError(Object.assign(new Error('not found'), { statusCode: 404 })), true);

  // Audit summary surfaces totalEndpoints, capRemaining, currentDisabledEndpoints, and unrelatedEndpoints
  const summary = summarizeWebhookEndpoints([
    { id: 'we_cur', url: `${DEFAULT_ENDPOINT_URL}/`, status: 'enabled' },
    { id: 'we_cur_dis', url: DEFAULT_ENDPOINT_URL, status: 'disabled' },
    { id: 'we_third', url: 'https://thirdparty.example.com/hook', status: 'enabled' },
  ]);
  assert.equal(summary.totalEndpoints, 3);
  assert.equal(summary.capRemaining, 13);
  assert.equal(summary.currentEnabledEndpoints.length, 1);
  assert.equal(summary.currentDisabledEndpoints.length, 1);
  assert.equal(summary.unrelatedEndpoints.length, 1);
  assert.equal(summary.unrelatedEndpoints[0].id, 'we_third');
});

test('stripeRequest enforces timeout before destroy and rotateStripeWebhookSecret handles setGithubVariable failure without deleting live endpoint', async () => {
  // 1. Timeout rejects with timeout error even when destroy() triggers synchronous error event
  const timeoutRequest = () => {
    const req = new EventEmitter();
    req.destroy = () => { req.emit('error', new Error('socket hang up')); };
    req.end = () => { req.emit('timeout'); };
    return req;
  };
  await assert.rejects(
    () => stripeRequest({ method: 'GET', path: '/v1/webhook_endpoints', apiKey: 'k', request: timeoutRequest, timeoutMs: 25 }),
    /timed out after 25ms/
  );

  // 2. Rollback falls back to disable when delete fails on setGithubSecret error
  const fallbackDisabled = [];
  await assert.rejects(() => rotateStripeWebhookSecret({
    repo: 'IgorGanapolsky/ThumbGate',
    stripeKey: ['sk', 'live', 'example'].join('_'),
    githubToken: ['ghs', 'example'].join('_'),
    listWebhookEndpoints: async () => [{ id: 'we_live', url: DEFAULT_ENDPOINT_URL, status: 'enabled' }],
    deleteWebhookEndpoint: async () => { throw new Error('delete 500'); },
    createWebhookEndpoint: async () => ({ id: 'we_orphan2', secret: ['whsec', 'lost'].join('_') }),
    disableWebhookEndpoint: async ({ endpointId }) => { fallbackDisabled.push(endpointId); return { status: 'disabled' }; },
    getSecretUpdatedAt: () => '2026-12-01T00:00:00Z',
    setGithubSecret: async () => { throw new Error('secret write failed'); },
    setGithubVariable: async () => {},
  }), (err) => err.disabledRollbackEndpointId === 'we_orphan2' && /rollback note: delete failed/.test(err.message));
  assert.deepEqual(fallbackDisabled, ['we_orphan2']);

  // 3. setGithubVariable failure AFTER setGithubSecret succeeds NEVER deletes the new endpoint; disables old and throws non-destructive partial error
  const deletedOnVarFail = [];
  const disabledOnVarFail = [];
  await assert.rejects(() => rotateStripeWebhookSecret({
    repo: 'IgorGanapolsky/ThumbGate',
    stripeKey: ['sk', 'live', 'example'].join('_'),
    githubToken: ['ghs', 'example'].join('_'),
    listWebhookEndpoints: async () => [{ id: 'we_live', url: DEFAULT_ENDPOINT_URL, status: 'enabled' }],
    deleteWebhookEndpoint: async ({ endpointId }) => { deletedOnVarFail.push(endpointId); return { deleted: true }; },
    createWebhookEndpoint: async () => ({ id: 'we_committed', secret: ['whsec', 'committed'].join('_') }),
    disableWebhookEndpoint: async ({ endpointId }) => { disabledOnVarFail.push(endpointId); return { status: 'disabled' }; },
    getSecretUpdatedAt: () => '2026-12-01T00:00:00Z',
    setGithubSecret: async () => {},
    setGithubVariable: async () => { throw new Error('variable write 500'); },
  }), (err) => err.newEndpointId === 'we_committed' && Array.isArray(err.deletedEndpointIds) && /kept live/.test(err.message));
  assert.deepEqual(deletedOnVarFail, []);
  assert.deepEqual(disabledOnVarFail, ['we_live']);

  // 4. listWebhookEndpoints terminates without duplicates on empty page OR stagnant cursor (and ignores fractional maxPages)
  let pageCalls = 0;
  const listed = await listWebhookEndpoints('k', {
    maxPages: 0.5,
    stripeRequest: async () => {
      pageCalls += 1;
      return pageCalls === 1
        ? { data: [{ id: 'we_1' }], has_more: true }
        : { data: [{ id: 'we_1' }], has_more: true };
    },
  });
  assert.equal(listed.length, 1);
  assert.equal(pageCalls, 2);

  // 4b. 404 on Step 5 disableWebhookEndpoint is idempotent; dryRun: false overrides DRY_RUN=true
  const okStep5 = await withEnv('DRY_RUN', 'true', () => rotateStripeWebhookSecret({
    repo: 'IgorGanapolsky/ThumbGate',
    stripeKey: ['sk', 'live', 'example'].join('_'),
    githubToken: ['ghs', 'example'].join('_'),
    dryRun: false,
    listWebhookEndpoints: async () => [{ id: 'we_live', url: DEFAULT_ENDPOINT_URL, status: 'enabled' }],
    createWebhookEndpoint: async () => ({ id: 'we_new_2', secret: ['whsec', 'new2'].join('_') }),
    disableWebhookEndpoint: async () => { throw Object.assign(new Error('already gone'), { statusCode: 404 }); },
    getSecretUpdatedAt: () => '2026-12-01T00:00:00Z',
    setGithubSecret: async () => {},
    setGithubVariable: async () => {},
  }));
  assert.equal(okStep5.dryRun, false);
  assert.deepEqual(okStep5.disabledEndpointIds, []);

  // 5. ALLOWED_CLI_FLAGS routes --audit, --disable-legacy --dry-run, --dry-run, rejects unknown and conflicting flags
  const { ALLOWED_CLI_FLAGS, main } = require('../scripts/rotate-stripe-webhook-secret');
  assert.deepEqual([...ALLOWED_CLI_FLAGS].sort(), ['--audit', '--disable-legacy', '--dry-run']);
  const origExit = process.exit;
  const origOutWrite = process.stdout.write.bind(process.stdout);
  const origErrWrite = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let errOut = '';
  let stdOut = '';
  let cliDryRunReceived = null;
  let cliLegacyDryRun = null;
  let cliAuditCalled = false;
  process.exit = (c) => { exitCode = c; };
  process.stdout.write = (s) => { stdOut += String(s); return true; };
  process.stderr.write = (s) => { errOut += String(s); return true; };
  try {
    await main(['--dry-run'], {
      rotateStripeWebhookSecret: async (opts) => { cliDryRunReceived = opts.dryRun; return { dryRun: true }; },
    });
    assert.equal(cliDryRunReceived, true);
    assert.match(stdOut, /"dryRun": true/);

    stdOut = '';
    await main(['--audit'], {
      auditStripeWebhookEndpoints: async () => { cliAuditCalled = true; return { healthy: true }; },
    });
    assert.equal(cliAuditCalled, true);
    assert.match(stdOut, /"healthy": true/);

    stdOut = '';
    await main(['--disable-legacy', '--dry-run'], {
      disableLegacyWebhookEndpoints: async (opts) => { cliLegacyDryRun = opts.dryRun; return { dryRun: true, legacyEnabledEndpoints: [] }; },
    });
    assert.equal(cliLegacyDryRun, true);
    assert.match(stdOut, /"legacyEnabledEndpoints"/);

    await main(['--bogus-flag']);
    assert.equal(exitCode, 1);
    assert.match(errOut, /Unknown CLI flag/);

    exitCode = null;
    errOut = '';
    await main(['--audit', '--disable-legacy']);
    assert.equal(exitCode, 1);
    assert.match(errOut, /Conflicting CLI flags/);
  } finally {
    process.exit = origExit;
    process.stdout.write = origOutWrite;
    process.stderr.write = origErrWrite;
  }
});

test('Adversarial hardening: dryRun/requireLive fail-closed, split-brain rollback refusal, Step 5 best-effort, stream errors, and audit health', async () => {
  const { isNotFoundError, summarizeWebhookEndpoints } = require('../scripts/rotate-stripe-webhook-secret');

  // 1. { dryRun: undefined } under DRY_RUN=true MUST stay in dryRun (never execute live writes)
  const dryFallback = await withEnv('DRY_RUN', 'true', () => rotateStripeWebhookSecret({
    repo: 'IgorGanapolsky/ThumbGate',
    stripeKey: ['sk', 'test', 'example'].join('_'),
    requireLive: false,
    dryRun: undefined,
    listWebhookEndpoints: async () => [
      { id: 'we_live', url: DEFAULT_ENDPOINT_URL, status: 'enabled' },
      { id: 'we_leg_live', url: LEGACY_ENDPOINT_URLS[0], status: 'enabled' },
    ],
    createWebhookEndpoint: async () => { throw new Error('must not create in dryRun'); },
  }));
  assert.equal(dryFallback.dryRun, true);
  assert.deepEqual(dryFallback.legacyEnabledEndpointIds, ['we_leg_live']);

  const legacyDryFallback = await withEnv('DRY_RUN', 'true', () => disableLegacyWebhookEndpoints({
    stripeKey: ['sk', 'test', 'example'].join('_'),
    requireLive: false,
    dryRun: undefined,
    listWebhookEndpoints: async () => [{ id: 'we_leg', url: LEGACY_ENDPOINT_URLS[0], status: 'enabled' }],
    disableWebhookEndpoint: async () => { throw new Error('must not disable in dryRun'); },
  }));
  assert.equal(legacyDryFallback.dryRun, true);

  // 1b. resolveDryRun throws TypeError on non-boolean fail-open values (null, '', 0)
  const { resolveDryRun } = require('../scripts/rotate-stripe-webhook-secret');
  assert.throws(() => resolveDryRun({ dryRun: null }), TypeError);
  assert.throws(() => resolveDryRun({ dryRun: '' }), TypeError);
  assert.throws(() => resolveDryRun({ dryRun: 0 }), TypeError);

  // 2. resolveRequireLiveStripeKey ignores undefined and rejects non-boolean fail-open values
  assert.equal(withEnv('REQUIRE_LIVE_STRIPE_KEY', 'false', () => resolveRequireLiveStripeKey({ requireLive: undefined })), false);
  assert.throws(() => resolveRequireLiveStripeKey({ requireLive: '' }), TypeError);
  assert.throws(() => resolveRequireLiveStripeKey({ requireLive: 0 }), TypeError);

  // 2b. Real getSecretUpdatedAt -> runGh parses "gh: Not Found (HTTP 404)" into err.statusCode = 404 (first-time secret creation)
  const firstTimeRolledBack = [];
  await assert.rejects(() => rotateStripeWebhookSecret({
    repo: 'IgorGanapolsky/ThumbGate',
    stripeKey: ['sk', 'live', 'example'].join('_'),
    githubToken: ['ghs', 'example'].join('_'),
    listWebhookEndpoints: async () => [
      { id: 'we_old_dis', url: DEFAULT_ENDPOINT_URL, status: 'disabled' },
      { id: 'we_live', url: DEFAULT_ENDPOINT_URL, status: 'enabled' },
    ],
    deleteWebhookEndpoint: async ({ endpointId }) => { firstTimeRolledBack.push(endpointId); return { deleted: true }; },
    createWebhookEndpoint: async () => ({ id: 'we_first_new', secret: ['whsec', 'first'].join('_') }),
    getSecretUpdatedAt: (opts) => getSecretUpdatedAt({
      ...opts,
      runner: (args, ropts) => runGh(args, {
        ...ropts,
        ghBinary: '/usr/bin/gh',
        spawnSyncImpl: () => ({ status: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' }),
      }),
    }),
    setGithubSecret: () => { throw new Error('gh secret set 403'); },
    setGithubVariable: () => {},
  }), (err) => !err.reconciliationRequired && Array.isArray(err.deletedEndpointIds) && err.deletedEndpointIds.includes('we_old_dis') && /403/.test(err.message));
  assert.deepEqual(firstTimeRolledBack, ['we_old_dis', 'we_first_new']);

  // 2c. First-time creation where setGithubSecret commits before timing out reports secretCommitted === true
  let ftRead = 0;
  await assert.rejects(() => rotateStripeWebhookSecret({
    repo: 'IgorGanapolsky/ThumbGate',
    stripeKey: ['sk', 'live', 'example'].join('_'),
    githubToken: ['ghs', 'example'].join('_'),
    listWebhookEndpoints: async () => [{ id: 'we_live', url: DEFAULT_ENDPOINT_URL, status: 'enabled' }],
    createWebhookEndpoint: async () => ({ id: 'we_first_commit', secret: ['whsec', 'first2'].join('_') }),
    getSecretUpdatedAt: (opts) => getSecretUpdatedAt({
      ...opts,
      runner: (args, ropts) => runGh(args, {
        ...ropts,
        ghBinary: '/usr/bin/gh',
        spawnSyncImpl: () => {
          ftRead += 1;
          return ftRead === 1
            ? { status: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' }
            : { status: 0, stdout: '2026-12-28T18:45:00Z\n', stderr: '' };
        },
      }),
    }),
    setGithubSecret: () => { throw new Error('ETIMEDOUT'); },
    setGithubVariable: () => {},
  }), (err) => err.reconciliationRequired === true && err.secretCommitted === true && err.newEndpointId === 'we_first_commit');

  // 2d. 1-second GitHub updated_at granularity guard: snapshot within <2s of now() fails closed to reconciliationRequired
  await assert.rejects(() => rotateStripeWebhookSecret({
    repo: 'IgorGanapolsky/ThumbGate',
    stripeKey: ['sk', 'live', 'example'].join('_'),
    githubToken: ['ghs', 'example'].join('_'),
    now: () => Date.parse('2026-12-28T18:45:00.500Z'),
    listWebhookEndpoints: async () => [{ id: 'we_live', url: DEFAULT_ENDPOINT_URL, status: 'enabled' }],
    createWebhookEndpoint: async () => ({ id: 'we_same_sec', secret: ['whsec', 'samesec'].join('_') }),
    deleteWebhookEndpoint: async () => { throw new Error('must not delete on same-second ambiguity'); },
    getSecretUpdatedAt: () => '2026-12-28T18:45:00Z',
    setGithubSecret: () => { throw new Error('ETIMEDOUT'); },
    setGithubVariable: () => {},
  }), (err) => err.reconciliationRequired === true && err.newEndpointId === 'we_same_sec' && /deleted=\[\]/.test(err.message));

  // 2d-bis. Delayed-commit timeout: even when updated_at is old (>2s) and matches on immediate read, ETIMEDOUT/transport failure MUST refuse destructive DELETE
  let timeoutDeletes = 0;
  await assert.rejects(() => rotateStripeWebhookSecret({
    repo: 'IgorGanapolsky/ThumbGate',
    stripeKey: ['sk', 'live', 'example'].join('_'),
    githubToken: ['ghs', 'example'].join('_'),
    now: () => Date.parse('2026-12-28T19:00:00Z'),
    listWebhookEndpoints: async () => [{ id: 'we_live', url: DEFAULT_ENDPOINT_URL, status: 'enabled' }],
    createWebhookEndpoint: async () => ({ id: 'we_delayed_commit', secret: ['whsec', 'delayed'].join('_') }),
    deleteWebhookEndpoint: async () => { timeoutDeletes += 1; return { deleted: true }; },
    getSecretUpdatedAt: () => '2026-12-01T00:00:00Z',
    setGithubSecret: () => { throw new Error('gh secret set failed: ETIMEDOUT'); },
    setGithubVariable: () => {},
  }), (err) => err.reconciliationRequired === true && err.secretCommitted === false && err.newEndpointId === 'we_delayed_commit');
  assert.equal(timeoutDeletes, 0, 'must NEVER delete new endpoint on ambiguous timeout even if immediate updated_at matches');

  // 2e. Empty "" or non-ISO "null" HTTP 200 updated_at responses MUST fail closed to reconciliationRequired without deleting we_new
  for (const badUpdatedAt of ['', 'null', 'not-a-date']) {
    let badDeletes = 0;
    await assert.rejects(() => rotateStripeWebhookSecret({
      repo: 'IgorGanapolsky/ThumbGate',
      stripeKey: ['sk', 'live', 'example'].join('_'),
      githubToken: ['ghs', 'example'].join('_'),
      listWebhookEndpoints: async () => [{ id: 'we_live', url: DEFAULT_ENDPOINT_URL, status: 'enabled' }],
      createWebhookEndpoint: async () => ({ id: 'we_bad_ts', secret: ['whsec', 'badts'].join('_') }),
      deleteWebhookEndpoint: async () => { badDeletes += 1; return { deleted: true }; },
      getSecretUpdatedAt: () => badUpdatedAt,
      setGithubSecret: () => { throw new Error('ETIMEDOUT'); },
      setGithubVariable: () => {},
    }), (err) => err.reconciliationRequired === true && err.newEndpointId === 'we_bad_ts');
    assert.equal(badDeletes, 0, `must not delete we_new when updated_at is ${JSON.stringify(badUpdatedAt)}`);
  }

  // 3. Split-brain protection: if STRIPE_WEBHOOK_SECRET updated_at CHANGED despite client error, REFUSE DELETE and keep we_new live
  let readCalls = 0;
  let rollbackDeletes = 0;
  await assert.rejects(() => rotateStripeWebhookSecret({
    repo: 'IgorGanapolsky/ThumbGate',
    stripeKey: ['sk', 'live', 'example'].join('_'),
    githubToken: ['ghs', 'example'].join('_'),
    listWebhookEndpoints: async () => [{ id: 'we_live', url: DEFAULT_ENDPOINT_URL, status: 'enabled' }],
    createWebhookEndpoint: async () => ({ id: 'we_committed_on_timeout', secret: ['whsec', 'committed2'].join('_') }),
    deleteWebhookEndpoint: async () => { rollbackDeletes += 1; return { deleted: true }; },
    getSecretUpdatedAt: () => {
      readCalls += 1;
      return readCalls === 1 ? '2026-12-01T00:00:00Z' : '2026-12-28T18:40:00Z';
    },
    setGithubSecret: () => { throw new Error('gh secret set timed out'); },
    setGithubVariable: () => {},
  }), (err) => err.reconciliationRequired === true && err.secretCommitted === true && err.newEndpointId === 'we_committed_on_timeout');
  assert.equal(rollbackDeletes, 0, 'must NEVER delete new endpoint after server-side secret commit');

  // 3b. Split-brain protection: if getSecretUpdatedAt fails (unverifiable), also REFUSE DELETE
  await assert.rejects(() => rotateStripeWebhookSecret({
    repo: 'IgorGanapolsky/ThumbGate',
    stripeKey: ['sk', 'live', 'example'].join('_'),
    githubToken: ['ghs', 'example'].join('_'),
    listWebhookEndpoints: async () => [{ id: 'we_live', url: DEFAULT_ENDPOINT_URL, status: 'enabled' }],
    createWebhookEndpoint: async () => ({ id: 'we_ambiguous', secret: ['whsec', 'ambig'].join('_') }),
    deleteWebhookEndpoint: async () => { rollbackDeletes += 1; return { deleted: true }; },
    getSecretUpdatedAt: () => { throw Object.assign(new Error('503 api unavailable'), { statusCode: 503 }); },
    setGithubSecret: () => { throw new Error('ETIMEDOUT'); },
    setGithubVariable: () => {},
  }), (err) => err.reconciliationRequired === true && err.secretCommitted === false && err.newEndpointId === 'we_ambiguous');
  assert.equal(rollbackDeletes, 0);

  // 3c. Rollback 404 tolerance (delete 404 + disable 404) & isNotFoundError stripeCode / message-only fallback
  assert.equal(isNotFoundError(Object.assign(new Error('missing'), { stripeCode: 'resource_missing' })), true);
  assert.equal(isNotFoundError(new Error('Stripe failed (404)')), true);
  await assert.rejects(() => rotateStripeWebhookSecret({
    repo: 'IgorGanapolsky/ThumbGate',
    stripeKey: ['sk', 'live', 'example'].join('_'),
    githubToken: ['ghs', 'example'].join('_'),
    listWebhookEndpoints: async () => [{ id: 'we_live', url: DEFAULT_ENDPOINT_URL, status: 'enabled' }],
    createWebhookEndpoint: async () => ({ id: 'we_gone_rb', secret: ['whsec', 'rb'].join('_') }),
    deleteWebhookEndpoint: async () => { throw Object.assign(new Error('already gone'), { stripeCode: 'resource_missing' }); },
    getSecretUpdatedAt: () => { throw Object.assign(new Error('not found'), { statusCode: 404 }); },
    setGithubSecret: () => { throw new Error('permission denied'); },
    setGithubVariable: () => {},
  }), (err) => !err.orphanedEndpointId && /permission denied/.test(err.message));

  // 3d. Fallback disable 404 during rollback (delete 500 -> disable 404 -> treated as cleanly rolled back)
  await assert.rejects(() => rotateStripeWebhookSecret({
    repo: 'IgorGanapolsky/ThumbGate',
    stripeKey: ['sk', 'live', 'example'].join('_'),
    githubToken: ['ghs', 'example'].join('_'),
    listWebhookEndpoints: async () => [{ id: 'we_live', url: DEFAULT_ENDPOINT_URL, status: 'enabled' }],
    createWebhookEndpoint: async () => ({ id: 'we_dis404', secret: ['whsec', 'd404'].join('_') }),
    deleteWebhookEndpoint: async () => { throw Object.assign(new Error('delete 500'), { statusCode: 500 }); },
    disableWebhookEndpoint: async () => { throw Object.assign(new Error('disable 404'), { statusCode: 404 }); },
    getSecretUpdatedAt: () => '2026-12-01T00:00:00Z',
    setGithubSecret: () => { throw new Error('secret rejected'); },
    setGithubVariable: () => {},
  }), (err) => !err.orphanedEndpointId && !err.disabledRollbackEndpointId && /secret rejected/.test(err.message));

  // 3e. Step 4-only partial failure attaches rotatedAtVariableError alongside newEndpointId/deletedEndpointIds/disabledEndpointIds
  await assert.rejects(() => rotateStripeWebhookSecret({
    repo: 'IgorGanapolsky/ThumbGate',
    stripeKey: ['sk', 'live', 'example'].join('_'),
    githubToken: ['ghs', 'example'].join('_'),
    listWebhookEndpoints: async () => [{ id: 'we_live', url: DEFAULT_ENDPOINT_URL, status: 'enabled' }],
    createWebhookEndpoint: async () => ({ id: 'we_s4', secret: ['whsec', 's4'].join('_') }),
    disableWebhookEndpoint: async ({ endpointId }) => ({ id: endpointId, status: 'disabled' }),
    getSecretUpdatedAt: () => '2026-12-01T00:00:00Z',
    setGithubSecret: () => {},
    setGithubVariable: () => { throw new Error('var api down'); },
  }), (err) => err.newEndpointId === 'we_s4' && /var api down/.test(err.rotatedAtVariableError || ''));

  // 4. Step 5 best-effort disable failure preserves newEndpointId, deletedEndpointIds, disabledEndpointIds, failedEndpointIds, and rotatedAtVariableError
  await assert.rejects(() => rotateStripeWebhookSecret({
    repo: 'IgorGanapolsky/ThumbGate',
    stripeKey: ['sk', 'live', 'example'].join('_'),
    githubToken: ['ghs', 'example'].join('_'),
    listWebhookEndpoints: async () => [
      { id: 'we_old_dis', url: DEFAULT_ENDPOINT_URL, status: 'disabled' },
      { id: 'we_old_1', url: DEFAULT_ENDPOINT_URL, status: 'enabled' },
      { id: 'we_old_2', url: DEFAULT_ENDPOINT_URL, status: 'enabled' },
    ],
    deleteWebhookEndpoint: async ({ endpointId }) => ({ id: endpointId, deleted: true }),
    createWebhookEndpoint: async () => ({ id: 'we_new_s5', secret: ['whsec', 's5'].join('_') }),
    disableWebhookEndpoint: async ({ endpointId }) => {
      if (endpointId === 'we_old_1') throw Object.assign(new Error('500 disable fail'), { statusCode: 500 });
      return { id: endpointId, status: 'disabled' };
    },
    getSecretUpdatedAt: () => '2026-12-01T00:00:00Z',
    setGithubSecret: () => {},
    setGithubVariable: () => { throw new Error('var fail'); },
  }), (err) => err.newEndpointId === 'we_new_s5'
    && err.deletedEndpointIds.includes('we_old_dis')
    && err.disabledEndpointIds.includes('we_old_2')
    && err.failedEndpointIds.includes('we_old_1')
    && /var fail/.test(err.rotatedAtVariableError || ''));

  // 5. disableLegacyWebhookEndpoints 404 idempotency and non-404 error propagation
  const leg404 = await disableLegacyWebhookEndpoints({
    stripeKey: ['sk', 'live', 'example'].join('_'),
    listWebhookEndpoints: async () => [{ id: 'we_leg_gone', url: LEGACY_ENDPOINT_URLS[0], status: 'enabled' }],
    disableWebhookEndpoint: async () => { throw Object.assign(new Error('404 gone'), { statusCode: 404 }); },
  });
  assert.deepEqual(leg404.disabledEndpointIds, []);
  await assert.rejects(() => disableLegacyWebhookEndpoints({
    stripeKey: ['sk', 'live', 'example'].join('_'),
    listWebhookEndpoints: async () => [{ id: 'we_leg_500', url: LEGACY_ENDPOINT_URLS[0], status: 'enabled' }],
    disableWebhookEndpoint: async () => { throw Object.assign(new Error('500 fail'), { statusCode: 500 }); },
  }), /500 fail/);

  // 6. stripeRequest res.on('error'), res.on('aborted'), premature close, undefined statusCode; runGh error+stderr combo; ghr_ redaction
  const emitResEvent = (eventName, arg, statusCode) => (_opts, onResponse) => {
    const req = new EventEmitter();
    req.end = () => {
      const res = new EventEmitter();
      res.statusCode = statusCode;
      res.complete = false;
      res.setEncoding = () => {};
      onResponse(res);
      res.emit(eventName, arg);
    };
    return req;
  };
  await assert.rejects(() => stripeRequest({ path: '/v1/x', apiKey: 'k', request: emitResEvent('error', new Error('stream broken'), 200) }), /response error: stream broken/);
  await assert.rejects(() => stripeRequest({ path: '/v1/x', apiKey: 'k', request: emitResEvent('aborted', undefined, 200) }), /response aborted/);
  await assert.rejects(() => stripeRequest({ path: '/v1/x', apiKey: 'k', request: emitResEvent('close', undefined, 200) }), /closed prematurely/);
  await assert.rejects(() => stripeRequest({ path: '/v1/x', apiKey: 'k', request: emitResEvent('end', undefined, undefined) }), /failed \(undefined\)/);
  // JSON `null` 2xx payload normalizes to {}; non-2xx JSON `null` rejects cleanly; non-JSON 502 with "(404)" preserves statusCode=502
  const jsonNull200 = createStripeRequestMock([{ statusCode: 200, body: 'null' }]);
  assert.deepEqual(await stripeRequest({ path: '/v1/null200', apiKey: 'k', request: jsonNull200.request }), {});
  const jsonNullMock = createStripeRequestMock([{ statusCode: 500, body: 'null' }]);
  await assert.rejects(() => stripeRequest({ path: '/v1/null', apiKey: 'k', request: jsonNullMock.request }), (err) => err.statusCode === 500);
  const nonJson502 = createStripeRequestMock([{ statusCode: 502, body: '<html>gateway (404)</html>' }]);
  await assert.rejects(
    () => stripeRequest({ path: '/v1/badgw', apiKey: 'k', request: nonJson502.request }),
    (err) => err.statusCode === 502 && isNotFoundError(err) === false
  );
  assert.throws(
    () => runGh(['secret', 'set', 'X'], {
      ghBinary: '/usr/bin/gh',
      spawnSyncImpl: () => ({ status: null, stdout: '', stderr: 'partial stderr', error: new Error('ETIMEDOUT') }),
    }),
    /ETIMEDOUT \| partial stderr/
  );
  assert.equal(redact(`tok ${['ghr', 'refresh987654'].join('_')}`), 'tok [REDACTED]');

  // 7. summarizeWebhookEndpoints.healthy requires REQUIRED_EVENTS (or '*') and rotation headroom
  const missingEv = summarizeWebhookEndpoints([
    { id: 'we_cur', url: DEFAULT_ENDPOINT_URL, status: 'enabled', enabled_events: ['checkout.session.completed'] },
  ]);
  assert.equal(missingEv.healthy, false);
  const wildcardEv = summarizeWebhookEndpoints([
    { id: 'we_cur', url: DEFAULT_ENDPOINT_URL, status: 'enabled', enabled_events: ['*'] },
  ]);
  assert.equal(wildcardEv.healthy, true);
  const fullThirdParty = summarizeWebhookEndpoints([
    { id: 'we_cur', url: DEFAULT_ENDPOINT_URL, status: 'enabled', enabled_events: REQUIRED_EVENTS },
    ...Array.from({ length: 15 }, (_, i) => ({ id: `we_ext_${i}`, url: `https://ext${i}.example.com/hook`, status: 'enabled' })),
  ]);
  assert.equal(fullThirdParty.capRemaining, 0);
  assert.equal(fullThirdParty.healthy, false);
});
