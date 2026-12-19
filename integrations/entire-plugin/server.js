#!/usr/bin/env node
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const {
  TRUSTED_DELIVERY_ISSUERS,
  generateKeyPair,
  createJwksFetcher,
  verifyInstallReceipt,
  verifyWebhookDelivery,
} = require('./crypto-auth');
const { EntirePluginClient } = require('./entire-client');
const { evaluateChange } = require('./evaluator');

const MAX_BODY_BYTES = 1024 * 1024;
const ZERO_SHA_RE = /^0+$/;

function readRawBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        const err = Object.assign(new Error('Payload too large'), { statusCode: 413 });
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function createPluginApp(config = {}) {
  const slug = config.slug || process.env.ENTIRE_PLUGIN_SLUG || 'thumbgate-policy-gate';
  const privateKeyPem = config.privateKeyPem || (process.env.ENTIRE_PLUGIN_PRIVATE_KEY_PATH
    ? fs.readFileSync(process.env.ENTIRE_PLUGIN_PRIVATE_KEY_PATH, 'utf8')
    : null);
  const kid = config.kid || process.env.ENTIRE_PLUGIN_KID || undefined;
  const installBaseUrl = config.installBaseUrl || process.env.ENTIRE_INSTALL_URL || `https://entire.com/plugins/${slug}/install`;
  const detailsUrl = config.detailsUrl || 'https://thumbgate.ai';
  const fetchImpl = config.fetchImpl || globalThis.fetch;
  const getKey = config.getKey || createJwksFetcher(fetchImpl);
  const trustedDeliveryIssuers = config.trustedDeliveryIssuers || TRUSTED_DELIVERY_ISSUERS;
  const allowedCores = config.allowedCores || null;
  const client = privateKeyPem ? new EntirePluginClient({ slug, privateKeyPem, kid, fetchImpl }) : null;

  const state = {
    pendingStates: new Map(),
    seenReceiptJtis: new Set(),
    seenDeliveryJtis: new Set(),
    handledDeliveries: new Set(),
    installations: new Map(),
  };

  function applyInstallationEvent(installationId, eventType, inst) {
    const existing = state.installations.get(installationId) || {
      installationId, revision: -1, suspended: false, repositorySelection: 'selected', repositoryIds: [],
    };
    const rev = typeof inst?.revision === 'number' ? inst.revision : existing.revision + 1;
    if (rev <= existing.revision) return existing;
    if (eventType === 'installation.deleted') {
      state.installations.delete(installationId);
      if (client) client.clearInstallationTokens(installationId);
      return null;
    }
    const updated = { ...existing, revision: rev };
    if (inst?.project_id) updated.projectId = inst.project_id;
    if (inst?.project) updated.project = inst.project;
    if (inst?.manage_url) updated.manageUrl = inst.manage_url;
    if (eventType === 'installation.created' || eventType === 'installation.updated') {
      updated.repositorySelection = inst?.repository_selection || 'selected';
      if (!inst?.repositories_omitted) updated.repositoryIds = Array.isArray(inst?.repository_ids) ? [...inst.repository_ids] : [];
    } else if (eventType === 'installation.repositories_added') {
      updated.repositoryIds = [...new Set([...updated.repositoryIds, ...(inst?.added_repository_ids || [])])];
    } else if (eventType === 'installation.repositories_removed') {
      const remove = new Set(inst?.removed_repository_ids || []);
      updated.repositoryIds = updated.repositoryIds.filter((id) => !remove.has(id));
    } else if (eventType === 'installation.suspended') {
      updated.suspended = true;
      if (client) client.clearInstallationTokens(installationId);
    } else if (eventType === 'installation.resumed') {
      updated.suspended = false;
    }
    state.installations.set(installationId, updated);
    return updated;
  }

  async function processChangeEvent(delivery) {
    if (!client) return { skipped: 'no-private-key' };
    if (state.installations.get(delivery.installation_id)?.suspended) return { skipped: 'installation-suspended' };
    const type = delivery.event?.type;
    const payload = delivery.event?.payload || {};
    let repoId = null;
    let branch = 'main';
    let headSha = null;
    let trailNumber = null;
    const commands = Array.isArray(payload.commands)
      ? payload.commands.filter((item) => {
        const command = typeof item === 'string' ? item : item?.command;
        return typeof command === 'string' && command.trim().length > 0;
      })
      : [];

    if (type === 'ref.created' || type === 'ref.updated') {
      if (!String(payload.ref || '').startsWith('refs/heads/')) return { skipped: 'non-branch-ref' };
      if (!payload.after || ZERO_SHA_RE.test(payload.after)) return { skipped: 'zero-sha' };
      repoId = payload.repository?.id;
      branch = String(payload.ref).replace(/^refs\/heads\//, '');
      headSha = payload.after;
    } else if (type === 'trail.change.opened' || type === 'trail.change.updated' || type === 'trail.change.reopened') {
      const change = payload.change || {};
      if (change.state === 'closed' || change.state === 'merged') return { skipped: 'closed-change' };
      repoId = payload.repository?.id || change.repository_id;
      branch = change.branch || 'main';
      headSha = change.head_sha;
      trailNumber = change.number ?? payload.trail?.number ?? null;
    } else {
      return { skipped: 'unhandled-event' };
    }
    if (!repoId || !headSha || !delivery.core_url || !delivery.api_url) return { skipped: 'missing-routing-fields' };

    // The webhook identifies a change, not proof that commands were evaluated.
    if (!commands.length) {
      return { evaluated: false, conclusion: 'neutral', skipped: 'no-command-evidence' };
    }
    const evaluation = evaluateChange({ commands, branch, headSha, detailsUrl });
    const checkToken = await client.mintInstallationToken({
      coreUrl: delivery.core_url, installationId: delivery.installation_id, repositoryId: repoId, permissions: { checks: 'write' },
    });
    await client.reportCheckRun({
      apiBaseUrl: delivery.api_url, repoId, sha: headSha, accessToken: checkToken, branch, checkSuite: evaluation.checkSuite,
    });

    if (trailNumber !== null) {
      const findingsToken = await client.mintInstallationToken({
        coreUrl: delivery.core_url, installationId: delivery.installation_id, repositoryId: repoId, permissions: { findings: 'write' },
      });
      const review = await client.startTrailReview({
        apiBaseUrl: delivery.api_url, repoId, trailNumber, headSha, accessToken: findingsToken, idempotencyKey: `${delivery.delivery_id}:review`,
      });
      const reviewId = review?.review_id || review?.id;
      if (reviewId) {
        await client.publishTrailFindings({
          apiBaseUrl: delivery.api_url, repoId, trailNumber, reviewId,
          summary: evaluation.trailReview.summary, comments: evaluation.trailReview.comments,
          conclusion: evaluation.trailReview.conclusion, accessToken: findingsToken, idempotencyKey: `${delivery.delivery_id}:publish`,
        });
      }
    }
    return { evaluated: true, conclusion: evaluation.conclusion, findingCount: evaluation.findings.length };
  }

  async function handler(req, res) {
    const url = new URL(req.url || '/', 'http://localhost');
    if (req.method === 'GET' && url.pathname === '/healthz') {
      return sendJson(res, 200, { ok: true, plugin: slug, docs: 'https://thumbgate.ai' });
    }
    if (req.method === 'GET' && url.pathname === '/install') {
      const st = crypto.randomBytes(24).toString('base64url');
      state.pendingStates.set(st, Date.now() + 10 * 60_000);
      const target = new URL(installBaseUrl);
      target.searchParams.set('state', st);
      res.writeHead(302, { location: target.toString() });
      return res.end();
    }
    if (req.method === 'GET' && url.pathname === '/callback') {
      const queryState = url.searchParams.get('state') || '';
      const receipt = url.searchParams.get('receipt') || '';
      const expires = state.pendingStates.get(queryState);
      if (!expires || expires < Date.now()) return sendJson(res, 400, { error: 'Invalid or expired state' });
      state.pendingStates.delete(queryState);
      try {
        const claims = await verifyInstallReceipt({
          token: receipt, queryState, expectedState: queryState, slug, seenJtis: state.seenReceiptJtis, getKey, allowedCores,
        });
        state.installations.set(claims.installation_id, {
          installationId: claims.installation_id, projectId: claims.project_id, projectName: claims.project_name || null,
          forge: claims.forge || null, manageUrl: claims.manage_url || null, revision: 0, suspended: false, repositorySelection: 'selected', repositoryIds: [],
        });
        return sendJson(res, 200, { ok: true, installation_id: claims.installation_id });
      } catch (err) {
        return sendJson(res, err.code === 'JWKS_UNAVAILABLE' ? 503 : 401, { error: err.message });
      }
    }
    if (url.pathname === '/webhook') {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' });
      let rawBody;
      try { rawBody = await readRawBody(req); } catch (err) { return sendJson(res, err.statusCode || 400, { error: err.message }); }
      try {
        await verifyWebhookDelivery({
          authHeader: req.headers.authorization, rawBody, slug, seenJtis: state.seenDeliveryJtis, getKey, trustedIssuers: trustedDeliveryIssuers,
        });
      } catch (err) {
        return sendJson(res, err.code === 'JWKS_UNAVAILABLE' ? 503 : 401, { error: err.message });
      }
      let delivery;
      try { delivery = JSON.parse(rawBody.toString('utf8')); } catch { return sendJson(res, 400, { error: 'Malformed JSON body' }); }
      if (delivery.plugin_id !== slug) return sendJson(res, 400, { error: 'Plugin mismatch' });
      if (delivery.delivery_id && state.handledDeliveries.has(delivery.delivery_id)) return sendJson(res, 200, { ok: true, duplicate: true });
      const eventType = delivery.event?.type || '';
      let outcome = { ok: true };
      if (eventType.startsWith('installation.')) {
        applyInstallationEvent(delivery.installation_id, eventType, delivery.event?.payload?.installation);
      } else {
        try { outcome = await processChangeEvent(delivery); } catch (err) { return sendJson(res, 500, { error: err.message }); }
      }
      if (delivery.delivery_id) state.handledDeliveries.add(delivery.delivery_id);
      return sendJson(res, 200, { ok: true, ...outcome });
    }
    return sendJson(res, 404, { error: 'Not found' });
  }

  return { handler, state, client, slug };
}

function runCli(argv) {
  const cmd = argv[2] || 'help';
  if (cmd === 'genkey') return console.log(JSON.stringify(generateKeyPair(), null, 2));
  if (cmd === 'check-commands') {
    const result = evaluateChange({ commands: argv.slice(3), headSha: process.env.HEAD_SHA || '0'.repeat(40) });
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.conclusion === 'failure' ? 1 : 0;
    return;
  }
  if (cmd === 'serve') {
    const port = Number(process.env.PORT || 8787);
    const app = createPluginApp();
    http.createServer((req, res) => { app.handler(req, res); }).listen(port, '0.0.0.0', () => {
      console.log(`ThumbGate Entire plugin (${app.slug}) listening on :${port}`);
    });
    return;
  }
  console.log('Usage: node integrations/entire-plugin/server.js <genkey|serve|check-commands [cmd...]>');
}

if (require.main === module) runCli(process.argv);

module.exports = { createPluginApp, applySafeRun: evaluateChange };
