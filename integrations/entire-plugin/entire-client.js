'use strict';

const { signPluginJwt } = require('./crypto-auth');

class EntirePluginClient {
  constructor({ slug, privateKeyPem, kid, fetchImpl = globalThis.fetch }) {
    this.slug = slug;
    this.privateKeyPem = privateKeyPem;
    this.kid = kid;
    this.fetch = fetchImpl;
    this.tokenCache = new Map();
  }

  clearInstallationTokens(installationId) {
    for (const key of this.tokenCache.keys()) {
      if (key.startsWith(`${installationId}:`)) this.tokenCache.delete(key);
    }
  }

  async requestJson(url, { method = 'GET', token, body, headers = {} }) {
    const res = await this.fetch(url, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/json',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON error body */ }
    if (!res.ok) {
      const err = new Error(`Entire API ${method} ${url} failed: HTTP ${res.status}`);
      err.status = res.status;
      err.code = json?.code || null;
      throw err;
    }
    return json;
  }

  async listInstallationRepositories({ coreUrl, installationId, cursor }) {
    const jwt = signPluginJwt({
      slug: this.slug,
      installationId,
      coreUrl,
      privateKeyPem: this.privateKeyPem,
      kid: this.kid,
    });
    const origin = new URL(coreUrl).origin;
    const qs = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
    const url = `${origin}/api/v1/plugins/${encodeURIComponent(this.slug)}/installations/${encodeURIComponent(installationId)}/repositories${qs}`;
    return this.requestJson(url, { token: jwt });
  }

  async mintInstallationToken({ coreUrl, installationId, repositoryId, permissions }) {
    const cacheKey = `${installationId}:${repositoryId || '*' }:${JSON.stringify(permissions)}`;
    const cached = this.tokenCache.get(cacheKey);
    if (cached && cached.expiresAtMs - 60_000 > Date.now()) return cached.token;
    const jwt = signPluginJwt({
      slug: this.slug,
      installationId,
      coreUrl,
      privateKeyPem: this.privateKeyPem,
      kid: this.kid,
    });
    const origin = new URL(coreUrl).origin;
    const url = `${origin}/api/v1/plugins/${encodeURIComponent(this.slug)}/installations/${encodeURIComponent(installationId)}/access-tokens`;
    const payload = repositoryId ? { repository_id: repositoryId, permissions } : { permissions };
    const data = await this.requestJson(url, { method: 'POST', token: jwt, body: payload });
    const expiresAtMs = data?.expires_at ? Date.parse(data.expires_at) : Date.now() + 40 * 60_000;
    this.tokenCache.set(cacheKey, { token: data.token, expiresAtMs });
    return data.token;
  }

  async reportCheckRun({ apiBaseUrl, repoId, sha, accessToken, branch, checkSuite, checkRuns = [] }) {
    const base = new URL(apiBaseUrl).origin;
    const url = `${base}/api/v1/repos/${encodeURIComponent(repoId)}/commits/${encodeURIComponent(sha)}/check-runs`;
    return this.requestJson(url, {
      method: 'POST',
      token: accessToken,
      body: { branch, check_suite: checkSuite, check_runs: checkRuns },
    });
  }

  async startTrailReview({ apiBaseUrl, repoId, trailNumber, headSha, accessToken, idempotencyKey }) {
    const base = new URL(apiBaseUrl).origin;
    const url = `${base}/api/v1/repos/${encodeURIComponent(repoId)}/trails/${encodeURIComponent(String(trailNumber))}/reviews`;
    return this.requestJson(url, {
      method: 'POST',
      token: accessToken,
      headers: idempotencyKey ? { 'idempotency-key': idempotencyKey } : {},
      body: { head_sha: headSha },
    });
  }

  async publishTrailFindings({
    apiBaseUrl,
    repoId,
    trailNumber,
    reviewId,
    summary,
    comments = [],
    conclusion = 'success',
    accessToken,
    idempotencyKey,
  }) {
    const base = new URL(apiBaseUrl).origin;
    const url = `${base}/api/v1/repos/${encodeURIComponent(repoId)}/trails/${encodeURIComponent(String(trailNumber))}/reviews/${encodeURIComponent(reviewId)}/comments`;
    return this.requestJson(url, {
      method: 'POST',
      token: accessToken,
      headers: idempotencyKey ? { 'idempotency-key': idempotencyKey } : {},
      body: { summary, comments, conclusion },
    });
  }
}

module.exports = { EntirePluginClient };
