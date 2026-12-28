#!/usr/bin/env node
'use strict';

const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { redactSecrets } = require('./secret-redaction');

const DEFAULT_ENDPOINT_URL = 'https://thumbgate-production.up.railway.app/v1/billing/webhook';
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const STRIPE_ENDPOINT_CAP = 16;
const REQUIRED_EVENTS = [
  'checkout.session.completed',
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
];
const LEGACY_ENDPOINT_URLS = [
  'https://rlhf-feedback-loop-production.up.railway.app/v1/billing/webhook',
  'https://rlhf-feedback-loop-710216278770.us-central1.run.app/v1/billing/webhook',
];
const FIXED_GH_BINARIES = ['/usr/bin/gh', '/usr/local/bin/gh', '/opt/homebrew/bin/gh'];
const SECRET_PATTERN = /(?:sk|rk)_(?:live|test)_[A-Za-z0-9]+|whsec_[A-Za-z0-9]+|gh[psour]_[A-Za-z0-9]+|github_pat_[A-Za-z0-9_]+/g;
const SECRET_STATE_UNKNOWN = Symbol('SECRET_STATE_UNKNOWN');

function redact(value) {
  return redactSecrets(String(value || '')).replaceAll(SECRET_PATTERN, '[REDACTED]');
}

function encodeForm(params) {
  const pairs = [];
  for (const [key, value] of Object.entries(params || {})) {
    if (Array.isArray(value)) {
      for (const item of value) {
        const arrayKey = `${key}[]`;
        pairs.push(`${encodeURIComponent(arrayKey)}=${encodeURIComponent(String(item))}`);
      }
      continue;
    }
    if (value !== undefined && value !== null) {
      pairs.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
    }
  }
  return pairs.join('&');
}

function assertLiveStripeKey(apiKey, requireLive = true) {
  if (!apiKey) {
    throw new Error('STRIPE_SECRET_KEY is required.');
  }
  if (requireLive && !/^(sk|rk)_live_/.test(apiKey)) {
    throw new Error('Refusing to rotate production webhook with a non-live Stripe key.');
  }
}

function stripeRequest({ method = 'GET', path, apiKey, body, request = https.request, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    const payload = body ? encodeForm(body) : '';
    const headers = {
      Authorization: `Bearer ${apiKey}`,
    };
    if (payload.length > 0) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const req = request({
      hostname: 'api.stripe.com',
      path,
      method,
      headers,
      timeout: timeoutMs,
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { raw += chunk; });
      res.on('error', (err) => {
        fail(new Error(`Stripe API ${method} ${path} response error: ${redact(err?.message || err)}`));
      });
      res.on('aborted', () => {
        fail(new Error(`Stripe API ${method} ${path} response aborted`));
      });
      res.on('close', () => {
        if (!settled && res.complete === false) {
          fail(new Error(`Stripe API ${method} ${path} response closed prematurely`));
        }
      });
      res.on('end', () => {
        if (settled) return;
        let parsed = {};
        try {
          parsed = raw ? JSON.parse(raw) : {};
        } catch {
          const parseErr = new Error(`Stripe returned non-JSON response (${res.statusCode}): ${redact(raw)}`);
          parseErr.statusCode = res.statusCode;
          fail(parseErr);
          return;
        }
        if (typeof res.statusCode !== 'number' || res.statusCode < 200 || res.statusCode >= 300) {
          const message = parsed?.error?.message ? parsed.error.message : raw;
          const err = new Error(`Stripe API ${method} ${path} failed (${res.statusCode}): ${redact(message)}`);
          err.statusCode = res.statusCode;
          err.stripeCode = parsed?.error?.code || null;
          fail(err);
          return;
        }
        settled = true;
        resolve(parsed && typeof parsed === 'object' ? parsed : {});
      });
    });
    if (typeof req.on === 'function') {
      req.on('timeout', () => {
        fail(new Error(`Stripe API ${method} ${path} timed out after ${timeoutMs}ms`));
        if (typeof req.destroy === 'function') req.destroy();
      });
      req.on('error', (err) => {
        fail(new Error(`Stripe API ${method} ${path} network error: ${redact(err?.message || err)}`));
      });
    }
    req.end(payload);
  });
}

async function listWebhookEndpoints(apiKey, options = {}) {
  const requestStripe = options.stripeRequest || stripeRequest;
  const maxPages = Number.isFinite(options.maxPages) && Math.trunc(options.maxPages) >= 1 ? Math.trunc(options.maxPages) : 100;
  const endpoints = [];
  const seenIds = new Set();
  let startingAfter = '';
  for (let pageNum = 0; pageNum < maxPages; pageNum += 1) {
    const suffix = startingAfter
      ? `&starting_after=${encodeURIComponent(startingAfter)}`
      : '';
    const response = await requestStripe({
      apiKey,
      path: `/v1/webhook_endpoints?limit=100${suffix}`,
    });
    const page = Array.isArray(response.data) ? response.data : [];
    if (page.length === 0) return endpoints;
    for (const item of page) {
      if (item && item.id) {
        if (seenIds.has(item.id)) continue;
        seenIds.add(item.id);
      }
      endpoints.push(item);
    }
    if (!response.has_more) return endpoints;
    const nextCursor = page.at(-1)?.id || '';
    if (!nextCursor || nextCursor === startingAfter) return endpoints;
    startingAfter = nextCursor;
  }
  return endpoints;
}

async function createWebhookEndpoint({ apiKey, endpointUrl, timestamp, stripeRequest: requestStripe = stripeRequest }) {
  const endpoint = await requestStripe({
    method: 'POST',
    path: '/v1/webhook_endpoints',
    apiKey,
    body: {
      url: endpointUrl,
      enabled_events: REQUIRED_EVENTS,
      description: `ThumbGate billing webhook rotated ${timestamp}`,
    },
  });
  if (!endpoint.id || !endpoint.secret) {
    throw new Error('Stripe webhook endpoint creation did not return both id and signing secret.');
  }
  return endpoint;
}

async function disableWebhookEndpoint({ apiKey, endpointId, stripeRequest: requestStripe = stripeRequest }) {
  return requestStripe({
    method: 'POST',
    path: `/v1/webhook_endpoints/${encodeURIComponent(endpointId)}`,
    apiKey,
    body: { disabled: true },
  });
}

function resolveGhBinary(options = {}) {
  const accessSync = options.accessSync || fs.accessSync;
  const candidates = options.candidates || FIXED_GH_BINARIES;

  for (const candidate of candidates) {
    try {
      accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Try the next fixed, system-owned path.
    }
  }

  throw new Error(`Unable to locate GH CLI in fixed paths: ${candidates.join(', ')}`);
}

function runGh(args, { token, input, ghBinary, accessSync, spawnSyncImpl = spawnSync, timeoutMs = 30_000 } = {}) {
  const result = spawnSyncImpl(ghBinary || resolveGhBinary({ accessSync }), args, {
    input,
    encoding: 'utf8',
    timeout: timeoutMs,
    env: {
      ...process.env,
      GH_TOKEN: token || process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '',
    },
  });
  if (result.status !== 0) {
    const parts = [
      result.error && result.error.message ? String(result.error.message).trim() : '',
      result.stderr ? String(result.stderr).trim() : '',
      result.stdout ? String(result.stdout).trim() : '',
    ].filter(Boolean);
    const detail = parts.length > 0 ? parts.join(' | ') : `exit status ${result.status}`;
    const err = new Error(`gh ${args.join(' ')} failed: ${redact(detail)}`);
    const httpMatch = detail.match(/\(HTTP (\d{3})\)/);
    if (httpMatch) {
      err.statusCode = Number(httpMatch[1]);
    }
    throw err;
  }
  return result.stdout.trim();
}

function getSecretUpdatedAt({ repo, token, secretName, runner = runGh }) {
  return runner([
    'api',
    `repos/${repo}/actions/secrets/${secretName}`,
    '--jq',
    '.updated_at',
  ], { token });
}

function setGithubSecret({ repo, token, name, value, runner = runGh }) {
  runner(['secret', 'set', name, '--repo', repo], { token, input: value });
}

function setGithubVariable({ repo, token, name, value, runner = runGh }) {
  runner(['variable', 'set', name, '--repo', repo, '--body', value], { token });
}

function normalizeUrl(url) {
  if (!url || typeof url !== 'string') return '';
  const trimmed = url.trim();
  try {
    const parsed = new URL(trimmed);
    const pathname = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${pathname}${parsed.search}`;
  } catch {
    return trimmed.replace(/\/+$/, '');
  }
}

// Only endpoints that are ALREADY disabled and belong to ThumbGate's billing webhook URLs
// (the current endpoint URL, a known legacy URL, or a legacy rlhf-feedback-loop host) may be deleted.
// Enabled endpoints and unrelated URLs are never touched.
function findDeletableDisabledEndpoints(endpoints, { endpointUrl = DEFAULT_ENDPOINT_URL, legacyEndpointUrls = LEGACY_ENDPOINT_URLS } = {}) {
  const allowed = new Set([endpointUrl, ...legacyEndpointUrls].map(normalizeUrl).filter(Boolean));
  return endpoints.filter((endpoint) => {
    if (!endpoint?.id || endpoint.status !== 'disabled') return false;
    const norm = normalizeUrl(endpoint.url);
    return allowed.has(norm) || isLegacyEndpointUrl(endpoint.url, { endpointUrl, legacyEndpointUrls });
  });
}

async function deleteWebhookEndpoint({ apiKey, endpointId, stripeRequest: requestStripe = stripeRequest }) {
  return requestStripe({
    method: 'DELETE',
    path: `/v1/webhook_endpoints/${encodeURIComponent(endpointId)}`,
    apiKey,
  });
}

function findSameUrlEndpoints(endpoints, endpointUrl, excludeId) {
  const target = normalizeUrl(endpointUrl);
  return endpoints.filter((endpoint) => endpoint?.id
    && endpoint.id !== excludeId
    && normalizeUrl(endpoint?.url) === target
    && endpoint?.status !== 'disabled');
}

function isEnabledEndpoint(endpoint) {
  return Boolean(endpoint?.id && endpoint?.url && endpoint?.status !== 'disabled');
}

function isNotFoundError(err) {
  if (!err) return false;
  if (err.statusCode === 404 || err.stripeCode === 'resource_missing') return true;
  if (err.statusCode != null) return false;
  return /\(404\)/.test(String(err.message || ''));
}

function isLegacyEndpointUrl(url, { endpointUrl = DEFAULT_ENDPOINT_URL, legacyEndpointUrls = LEGACY_ENDPOINT_URLS } = {}) {
  const norm = normalizeUrl(url);
  if (!norm || norm === normalizeUrl(endpointUrl)) return false;
  if (legacyEndpointUrls.map(normalizeUrl).includes(norm)) return true;
  try {
    const host = new URL(norm).hostname.toLowerCase();
    return /^(?:[^.]+\.)?rlhf-feedback-loop(?:-[^.]*)?\.(?:up\.railway\.app|(?:[a-z0-9-]+\.)?run\.app)$/.test(host);
  } catch {
    return false;
  }
}

function findLegacyEnabledEndpoints(endpoints, options = {}) {
  return endpoints.filter((endpoint) => isEnabledEndpoint(endpoint) && isLegacyEndpointUrl(endpoint.url, options));
}

function hasRequiredEvents(enabledEvents) {
  if (!Array.isArray(enabledEvents)) return false;
  if (enabledEvents.includes('*')) return true;
  return REQUIRED_EVENTS.every((ev) => enabledEvents.includes(ev));
}

function summarizeWebhookEndpoints(endpoints, { endpointUrl = DEFAULT_ENDPOINT_URL, legacyEndpointUrls = LEGACY_ENDPOINT_URLS } = {}) {
  const targetNorm = normalizeUrl(endpointUrl);
  const currentEnabledEndpoints = endpoints
    .filter((endpoint) => isEnabledEndpoint(endpoint) && normalizeUrl(endpoint.url) === targetNorm)
    .map((endpoint) => ({
      id: endpoint.id,
      url: redact(endpoint.url),
      status: endpoint.status,
      enabled_events: endpoint.enabled_events || [],
    }));
  const currentDisabledEndpoints = endpoints
    .filter((endpoint) => endpoint?.id && endpoint?.status === 'disabled' && normalizeUrl(endpoint.url) === targetNorm)
    .map((endpoint) => ({ id: endpoint.id, url: redact(endpoint.url), status: endpoint.status }));
  const legacyEnabledEndpoints = findLegacyEnabledEndpoints(endpoints, { endpointUrl, legacyEndpointUrls })
    .map((endpoint) => ({
      id: endpoint.id,
      url: redact(endpoint.url),
      status: endpoint.status,
      enabled_events: endpoint.enabled_events || [],
    }));
  const legacyDisabledEndpoints = endpoints
    .filter((endpoint) => endpoint?.id && endpoint?.status === 'disabled' && isLegacyEndpointUrl(endpoint.url, { endpointUrl, legacyEndpointUrls }))
    .map((endpoint) => ({ id: endpoint.id, url: redact(endpoint.url), status: endpoint.status }));
  const unrelatedEndpoints = endpoints
    .filter((endpoint) => endpoint?.id
      && normalizeUrl(endpoint.url) !== targetNorm
      && !isLegacyEndpointUrl(endpoint.url, { endpointUrl, legacyEndpointUrls }))
    .map((endpoint) => ({ id: endpoint.id, url: redact(endpoint.url), status: endpoint.status || 'unknown' }));

  const capRemaining = Math.max(0, STRIPE_ENDPOINT_CAP - endpoints.length);
  const hasRotationHeadroom = capRemaining > 0
    || currentDisabledEndpoints.length > 0
    || legacyDisabledEndpoints.length > 0;
  const currentCoversRequiredEvents = currentEnabledEndpoints.length === 1
    && hasRequiredEvents(currentEnabledEndpoints[0].enabled_events);

  return {
    endpointUrl,
    totalEndpoints: endpoints.length,
    capRemaining,
    healthy: currentCoversRequiredEvents && legacyEnabledEndpoints.length === 0 && hasRotationHeadroom,
    currentEnabledEndpoints,
    currentDisabledEndpoints,
    legacyEnabledEndpoints,
    legacyDisabledEndpoints,
    unrelatedEndpoints,
    requiredEvents: REQUIRED_EVENTS,
  };
}

async function auditStripeWebhookEndpoints(options = {}) {
  const endpointUrl = options.endpointUrl || process.env.STRIPE_WEBHOOK_ENDPOINT_URL || DEFAULT_ENDPOINT_URL;
  const stripeKey = options.stripeKey || process.env.STRIPE_SECRET_KEY;
  const requireLive = resolveRequireLiveStripeKey(options);
  const listEndpoints = options.listWebhookEndpoints || listWebhookEndpoints;

  assertLiveStripeKey(stripeKey, requireLive);
  const endpoints = await listEndpoints(stripeKey);
  return summarizeWebhookEndpoints(endpoints, {
    endpointUrl,
    legacyEndpointUrls: options.legacyEndpointUrls || LEGACY_ENDPOINT_URLS,
  });
}

async function disableLegacyWebhookEndpoints(options = {}) {
  const endpointUrl = options.endpointUrl || process.env.STRIPE_WEBHOOK_ENDPOINT_URL || DEFAULT_ENDPOINT_URL;
  const stripeKey = options.stripeKey || process.env.STRIPE_SECRET_KEY;
  const requireLive = resolveRequireLiveStripeKey(options);
  const dryRun = resolveDryRun(options);
  const listEndpoints = options.listWebhookEndpoints || listWebhookEndpoints;
  const disableEndpoint = options.disableWebhookEndpoint || disableWebhookEndpoint;

  assertLiveStripeKey(stripeKey, requireLive);
  const before = await listEndpoints(stripeKey);
  const legacyEnabledEndpoints = findLegacyEnabledEndpoints(before, {
    endpointUrl,
    legacyEndpointUrls: options.legacyEndpointUrls || LEGACY_ENDPOINT_URLS,
  });

  if (dryRun) {
    return {
      dryRun: true,
      endpointUrl,
      legacyEnabledEndpoints: legacyEnabledEndpoints.map((endpoint) => ({
        id: endpoint.id,
        url: redact(endpoint.url),
        status: endpoint.status,
      })),
      disabledEndpointIds: [],
    };
  }

  const disabledEndpointIds = [];
  for (const endpoint of legacyEnabledEndpoints) {
    try {
      await disableEndpoint({ apiKey: stripeKey, endpointId: endpoint.id });
      disabledEndpointIds.push(endpoint.id);
    } catch (err) {
      if (isNotFoundError(err)) continue;
      throw err;
    }
  }

  return {
    dryRun: false,
    endpointUrl,
    disabledEndpointIds,
    legacyEnabledCountBefore: legacyEnabledEndpoints.length,
  };
}

function resolveDryRun(options = {}) {
  if (options && options.dryRun !== undefined) {
    if (typeof options.dryRun !== 'boolean') {
      throw new TypeError('options.dryRun must be a boolean when provided.');
    }
    return options.dryRun;
  }
  return process.env.DRY_RUN === 'true';
}

function resolveRequireLiveStripeKey(options = {}) {
  if (options && options.requireLive !== undefined) {
    if (typeof options.requireLive !== 'boolean') {
      throw new TypeError('options.requireLive must be a boolean when provided.');
    }
    return options.requireLive;
  }
  const envModes = {
    false: false,
    true: true,
  };
  return envModes[process.env.REQUIRE_LIVE_STRIPE_KEY] ?? true;
}

const SECRET_GRANULARITY_GUARD_MS = 2000;

function isAmbiguousSecretWriteError(err) {
  if (!err) return true;
  if (typeof err.statusCode === 'number') {
    if (err.statusCode >= 400 && err.statusCode < 500) return false;
    if (err.statusCode >= 500) return true;
  }
  const msg = String(err.message || '');
  return /\b(ETIMEDOUT|ECONNRESET|EPIPE|EAI_AGAIN|ENOTFOUND|ENETUNREACH|ECONNABORTED)\b|timed?\s*out|timeout|socket\s+hang\s+up|connection\s+(?:reset|closed|aborted)|unexpected\s+eof|\(HTTP 5\d\d\)/i.test(msg);
}

async function readSecretUpdatedAtSafe({ getSecretUpdatedAt: readSecret, repo, token, secretName }) {
  try {
    const updatedAt = await readSecret({ repo, token, secretName });
    if (typeof updatedAt === 'string' && updatedAt.trim() && Number.isFinite(Date.parse(updatedAt.trim()))) {
      return updatedAt.trim();
    }
    return SECRET_STATE_UNKNOWN;
  } catch (err) {
    if (isNotFoundError(err)) return null;
    return SECRET_STATE_UNKNOWN;
  }
}

async function rotateStripeWebhookSecret(options = {}) {
  const endpointUrl = options.endpointUrl || process.env.STRIPE_WEBHOOK_ENDPOINT_URL || DEFAULT_ENDPOINT_URL;
  const repo = options.repo !== undefined ? options.repo : process.env.GITHUB_REPOSITORY;
  const stripeKey = options.stripeKey || process.env.STRIPE_SECRET_KEY;
  const githubToken = options.githubToken || process.env.GH_ADMIN_TOKEN || process.env.THUMBGATE_MAINTENANCE_GH_TOKEN;
  const timestamp = options.timestamp || new Date().toISOString();
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const requireLive = resolveRequireLiveStripeKey(options);
  const dryRun = resolveDryRun(options);
  const stripe = {
    listWebhookEndpoints: options.listWebhookEndpoints || listWebhookEndpoints,
    createWebhookEndpoint: options.createWebhookEndpoint || createWebhookEndpoint,
    disableWebhookEndpoint: options.disableWebhookEndpoint || disableWebhookEndpoint,
    deleteWebhookEndpoint: options.deleteWebhookEndpoint || deleteWebhookEndpoint,
  };
  const github = {
    getSecretUpdatedAt: options.getSecretUpdatedAt || getSecretUpdatedAt,
    setGithubSecret: options.setGithubSecret || setGithubSecret,
    setGithubVariable: options.setGithubVariable || setGithubVariable,
  };

  assertLiveStripeKey(stripeKey, requireLive);
  if (!repo) {
    throw new Error('GITHUB_REPOSITORY is required.');
  }
  if (dryRun || githubToken) {
    // Dry runs only need Stripe read access; real rotations also need GitHub secret write access.
  } else {
    throw new Error('THUMBGATE_MAINTENANCE_GH_TOKEN is required to update GitHub Secrets and Variables.');
  }

  const before = await stripe.listWebhookEndpoints(stripeKey);
  const replacementCandidates = findSameUrlEndpoints(before, endpointUrl);
  const legacyEndpointUrls = options.legacyEndpointUrls || LEGACY_ENDPOINT_URLS;
  const legacyEnabled = findLegacyEnabledEndpoints(before, { endpointUrl, legacyEndpointUrls });
  const deletableDisabled = findDeletableDisabledEndpoints(before, { endpointUrl, legacyEndpointUrls });
  const targetNorm = normalizeUrl(endpointUrl);
  const unrelatedEndpointIds = before
    .filter((endpoint) => endpoint?.id
      && normalizeUrl(endpoint.url) !== targetNorm
      && !isLegacyEndpointUrl(endpoint.url, { endpointUrl, legacyEndpointUrls }))
    .map((endpoint) => endpoint.id);
  if (dryRun) {
    return {
      dryRun: true,
      endpointUrl,
      totalEndpoints: before.length,
      capRemaining: Math.max(0, STRIPE_ENDPOINT_CAP - before.length),
      matchingEnabledEndpoints: replacementCandidates.map((endpoint) => endpoint.id),
      legacyEnabledEndpointIds: legacyEnabled.map((endpoint) => endpoint.id),
      wouldDeleteEndpointIds: deletableDisabled.map((endpoint) => endpoint.id),
      unrelatedEndpointIds,
      requiredEvents: REQUIRED_EVENTS,
    };
  }

  // Free Stripe's 16-endpoint cap (disabled endpoints still count) by deleting only
  // already-disabled ThumbGate billing/legacy endpoints before creating the replacement.
  // Treat 404 / resource_missing as idempotent (already deleted concurrently).
  const deletedEndpointIds = [];
  for (const stale of deletableDisabled) {
    if (stale.status !== 'disabled') continue;
    try {
      await stripe.deleteWebhookEndpoint({ apiKey: stripeKey, endpointId: stale.id });
      deletedEndpointIds.push(stale.id);
    } catch (err) {
      if (isNotFoundError(err)) continue;
      throw err;
    }
  }

  // Snapshot STRIPE_WEBHOOK_SECRET's updated_at before creating/writing so an ambiguous
  // timeout or transport error during setGithubSecret never triggers a split-brain DELETE
  // if GitHub actually committed the new signing secret server-side. Because GitHub's
  // Actions Secrets API has 1-second updated_at resolution, treat a snapshot within 2s of
  // now() as unverifiable (fail closed to non-destructive reconciliation).
  let beforeSecretUpdatedAt = await readSecretUpdatedAtSafe({
    getSecretUpdatedAt: github.getSecretUpdatedAt,
    repo,
    token: githubToken,
    secretName: 'STRIPE_WEBHOOK_SECRET',
  });
  if (typeof beforeSecretUpdatedAt === 'string') {
    const beforeMs = Date.parse(beforeSecretUpdatedAt);
    if (Number.isFinite(beforeMs) && Math.abs(now() - beforeMs) < SECRET_GRANULARITY_GUARD_MS) {
      beforeSecretUpdatedAt = SECRET_STATE_UNKNOWN;
    }
  }

  const endpoint = await stripe.createWebhookEndpoint({ apiKey: stripeKey, endpointUrl, timestamp });
  try {
    await github.setGithubSecret({
      repo,
      token: githubToken,
      name: 'STRIPE_WEBHOOK_SECRET',
      value: endpoint.secret,
    });
  } catch (err) {
    const baseMsg = redact(err?.message || err);
    const afterSecretUpdatedAt = await readSecretUpdatedAtSafe({
      getSecretUpdatedAt: github.getSecretUpdatedAt,
      repo,
      token: githubToken,
      secretName: 'STRIPE_WEBHOOK_SECRET',
    });
    const ambiguousWrite = isAmbiguousSecretWriteError(err);
    const provenUnchanged = !ambiguousWrite
      && beforeSecretUpdatedAt !== SECRET_STATE_UNKNOWN
      && afterSecretUpdatedAt !== SECRET_STATE_UNKNOWN
      && afterSecretUpdatedAt === beforeSecretUpdatedAt;

    if (!provenUnchanged) {
      const secretCommitted = beforeSecretUpdatedAt !== SECRET_STATE_UNKNOWN
        && afterSecretUpdatedAt !== SECRET_STATE_UNKNOWN
        && afterSecretUpdatedAt !== beforeSecretUpdatedAt;
      const reason = secretCommitted
        ? 'STRIPE_WEBHOOK_SECRET updated_at changed server-side despite client error'
        : ambiguousWrite
          ? 'ambiguous timeout/transport error during STRIPE_WEBHOOK_SECRET write; in-flight commit may still complete'
          : 'unable to verify whether STRIPE_WEBHOOK_SECRET was committed server-side';
      const delNote = `deleted=[${deletedEndpointIds.join(',')}]`;
      const reconErr = new Error(
        `${baseMsg} (RECONCILIATION REQUIRED: ${reason}; keeping new Stripe endpoint ${endpoint.id} live to avoid split-brain; ${delNote})`
      );
      reconErr.reconciliationRequired = true;
      reconErr.secretCommitted = secretCommitted;
      reconErr.newEndpointId = endpoint.id;
      reconErr.deletedEndpointIds = deletedEndpointIds;
      throw reconErr;
    }

    const rollbackErrors = [];
    let rolledBack = false;
    let fallbackDisabled = false;
    try {
      await stripe.deleteWebhookEndpoint({ apiKey: stripeKey, endpointId: endpoint.id });
      rolledBack = true;
    } catch (delErr) {
      if (isNotFoundError(delErr)) {
        rolledBack = true;
      } else {
        rollbackErrors.push(`delete ${endpoint.id}: ${redact(delErr?.message || delErr)}`);
        try {
          await stripe.disableWebhookEndpoint({ apiKey: stripeKey, endpointId: endpoint.id });
          rolledBack = true;
          fallbackDisabled = true;
        } catch (disErr) {
          if (isNotFoundError(disErr)) {
            rolledBack = true;
          } else {
            rollbackErrors.push(`disable ${endpoint.id}: ${redact(disErr?.message || disErr)}`);
          }
        }
      }
    }
    const delNote = `deleted=[${deletedEndpointIds.join(',')}]`;
    if (!rolledBack) {
      const wrapped = new Error(
        `${baseMsg} (CRITICAL: rollback failed for orphaned Stripe endpoint ${endpoint.id}; ${delNote}: ${rollbackErrors.join('; ')})`
      );
      wrapped.orphanedEndpointId = endpoint.id;
      wrapped.deletedEndpointIds = deletedEndpointIds;
      throw wrapped;
    }
    if (fallbackDisabled) {
      const fallbackErr = new Error(
        `${baseMsg} (rollback note: delete failed for ${endpoint.id}; disabled endpoint instead; ${delNote} [${rollbackErrors.join('; ')}])`
      );
      fallbackErr.disabledRollbackEndpointId = endpoint.id;
      fallbackErr.deletedEndpointIds = deletedEndpointIds;
      throw fallbackErr;
    }
    const rollbackCleanErr = new Error(`${baseMsg} (${delNote})`);
    rollbackCleanErr.deletedEndpointIds = deletedEndpointIds;
    throw rollbackCleanErr;
  }

  // Intentionally do NOT touch STRIPE_SECRET_KEY_ROTATED_AT here. Rotating the webhook
  // secret does not rotate STRIPE_SECRET_KEY, and the key secret's updated_at can be far
  // older than the recorded rotation date, which would make the deploy policy block deploys.
  let rotatedAtVariableError = null;
  try {
    await github.setGithubVariable({
      repo,
      token: githubToken,
      name: 'STRIPE_WEBHOOK_SECRET_ROTATED_AT',
      value: timestamp,
    });
  } catch (varErr) {
    rotatedAtVariableError = redact(varErr?.message || varErr);
  }

  const disabledEndpointIds = [];
  const failedDisableErrors = [];
  const failedEndpointIds = [];
  for (const oldEndpoint of replacementCandidates.filter((item) => item.id !== endpoint.id)) {
    try {
      await stripe.disableWebhookEndpoint({ apiKey: stripeKey, endpointId: oldEndpoint.id });
      disabledEndpointIds.push(oldEndpoint.id);
    } catch (err) {
      if (isNotFoundError(err)) continue;
      failedEndpointIds.push(oldEndpoint.id);
      failedDisableErrors.push(`${oldEndpoint.id}: ${redact(err?.message || err)}`);
    }
  }

  if (failedDisableErrors.length > 0) {
    const varSuffix = rotatedAtVariableError ? `; STRIPE_WEBHOOK_SECRET_ROTATED_AT update also failed: ${rotatedAtVariableError}` : '';
    const step5Err = new Error(
      `STRIPE_WEBHOOK_SECRET committed for new endpoint ${endpoint.id} (kept live; deleted=[${deletedEndpointIds.join(',')}]; disabled=[${disabledEndpointIds.join(',')}]), but disabling old endpoint(s) failed: ${failedDisableErrors.join('; ')}${varSuffix}`
    );
    step5Err.newEndpointId = endpoint.id;
    step5Err.deletedEndpointIds = deletedEndpointIds;
    step5Err.disabledEndpointIds = disabledEndpointIds;
    step5Err.failedEndpointIds = failedEndpointIds;
    if (rotatedAtVariableError) step5Err.rotatedAtVariableError = rotatedAtVariableError;
    throw step5Err;
  }

  if (rotatedAtVariableError) {
    const partialErr = new Error(
      `STRIPE_WEBHOOK_SECRET committed for new endpoint ${endpoint.id} (kept live; deleted=[${deletedEndpointIds.join(',')}]; disabled=[${disabledEndpointIds.join(',')}]), but updating STRIPE_WEBHOOK_SECRET_ROTATED_AT failed: ${rotatedAtVariableError}`
    );
    partialErr.newEndpointId = endpoint.id;
    partialErr.deletedEndpointIds = deletedEndpointIds;
    partialErr.disabledEndpointIds = disabledEndpointIds;
    partialErr.rotatedAtVariableError = rotatedAtVariableError;
    throw partialErr;
  }

  return {
    dryRun: false,
    endpointUrl,
    newEndpointId: endpoint.id,
    deletedEndpointIds,
    disabledEndpointIds,
    requiredEvents: REQUIRED_EVENTS,
    rotatedAt: timestamp,
  };
}

const ALLOWED_CLI_FLAGS = new Set(['--audit', '--disable-legacy', '--dry-run']);

async function main(argv = process.argv.slice(2), deps = {}) {
  try {
    const args = new Set(argv);
    const unknown = argv.filter((arg) => !ALLOWED_CLI_FLAGS.has(arg));
    if (unknown.length > 0) {
      throw new Error(`Unknown CLI flag(s): ${unknown.join(', ')}. Allowed flags: --audit, --disable-legacy, --dry-run.`);
    }
    if (args.has('--audit') && args.has('--disable-legacy')) {
      throw new Error('Conflicting CLI flags: --audit and --disable-legacy cannot be combined.');
    }
    const auditFn = deps.auditStripeWebhookEndpoints || auditStripeWebhookEndpoints;
    const disableLegacyFn = deps.disableLegacyWebhookEndpoints || disableLegacyWebhookEndpoints;
    const rotateFn = deps.rotateStripeWebhookSecret || rotateStripeWebhookSecret;
    const dryRunOpt = args.has('--dry-run') ? { dryRun: true } : {};
    let result;
    if (args.has('--audit')) {
      result = await auditFn();
    } else if (args.has('--disable-legacy')) {
      result = await disableLegacyFn(dryRunOpt);
    } else {
      result = await rotateFn(dryRunOpt);
    }
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (err) {
    process.stderr.write(`${redact(err?.message ? err.message : err)}\n`);
    process.exit(1);
  }
}

function isCliInvocation(argv = process.argv) {
  return path.resolve(argv[1] || '') === __filename;
}

if (isCliInvocation()) {
  main();
}

module.exports = {
  ALLOWED_CLI_FLAGS,
  DEFAULT_ENDPOINT_URL,
  DEFAULT_REQUEST_TIMEOUT_MS,
  LEGACY_ENDPOINT_URLS,
  REQUIRED_EVENTS,
  STRIPE_ENDPOINT_CAP,
  assertLiveStripeKey,
  auditStripeWebhookEndpoints,
  createWebhookEndpoint,
  disableLegacyWebhookEndpoints,
  deleteWebhookEndpoint,
  disableWebhookEndpoint,
  encodeForm,
  findDeletableDisabledEndpoints,
  findLegacyEnabledEndpoints,
  findSameUrlEndpoints,
  getSecretUpdatedAt,
  isLegacyEndpointUrl,
  isNotFoundError,
  listWebhookEndpoints,
  main,
  normalizeUrl,
  redact,
  resolveDryRun,
  resolveGhBinary,
  resolveRequireLiveStripeKey,
  rotateStripeWebhookSecret,
  runGh,
  setGithubSecret,
  setGithubVariable,
  stripeRequest,
  summarizeWebhookEndpoints,
};
