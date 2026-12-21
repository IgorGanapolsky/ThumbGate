'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  evaluateDeployPolicy,
  formatReport,
  parseTimestamp,
  getAgeDays,
  resolveEnvValue,
} = require('../scripts/deploy-policy');

function isoDaysAgo(days) {
  return new Date(Date.now() - (days * 86_400_000)).toISOString();
}

test('parseTimestamp returns null for invalid input', () => {
  assert.equal(parseTimestamp('not-a-date'), null);
  assert.equal(parseTimestamp(''), null);
});

test('getAgeDays returns rounded day age', () => {
  const now = new Date('2026-03-12T00:00:00.000Z');
  const then = new Date('2026-03-10T00:00:00.000Z');
  assert.equal(getAgeDays(then, now), 2);
});

test('deploy policy passes when required vars and fresh secrets are present', () => {
  const report = evaluateDeployPolicy({
    THUMBGATE_API_KEY: 'tg_live_key',
    THUMBGATE_API_KEY_ROTATED_AT: isoDaysAgo(5),
    STRIPE_SECRET_KEY: 'sk_live_example',
    STRIPE_SECRET_KEY_ROTATED_AT: isoDaysAgo(5),
    STRIPE_WEBHOOK_SECRET: 'whsec_example',
    STRIPE_WEBHOOK_SECRET_ROTATED_AT: isoDaysAgo(5),
    RAILWAY_TOKEN: 'railway_token',
    RAILWAY_TOKEN_ROTATED_AT: isoDaysAgo(10),
    RAILWAY_PROJECT_ID: 'proj_123',
    RAILWAY_ENVIRONMENT_ID: 'env_123',
    RAILWAY_HEALTHCHECK_URL: 'https://thumbgate-production.up.railway.app/health',
    THUMBGATE_PUBLIC_APP_ORIGIN: 'https://thumbgate-production.up.railway.app',
    THUMBGATE_BILLING_API_BASE_URL: 'https://billing.example.com',
  }, {
    profiles: ['runtime', 'billing', 'deploy'],
  });

  assert.equal(report.ok, true);
  assert.equal(report.errors.length, 0);
  assert.equal(report.warnings.length, 0);
});

test('deploy policy infers canonical hosted config when billing vars are omitted', () => {
  const report = evaluateDeployPolicy({
    RAILWAY_TOKEN: 'railway_token',
    RAILWAY_TOKEN_ROTATED_AT: isoDaysAgo(1),
    RAILWAY_PROJECT_ID: 'proj_123',
    RAILWAY_ENVIRONMENT_ID: 'env_123',
    RAILWAY_HEALTHCHECK_URL: 'https://thumbgate-production.up.railway.app/health',
  }, {
    profiles: ['deploy'],
  });

  assert.equal(report.ok, true);
  assert.equal(report.errors.length, 0);
});

test('deploy policy accepts an API token with its own rotation timestamp', () => {
  const report = evaluateDeployPolicy({
    RAILWAY_API_TOKEN: 'api-token-fixture',
    RAILWAY_API_TOKEN_ROTATED_AT: isoDaysAgo(1),
    RAILWAY_PROJECT_ID: 'proj_123',
    RAILWAY_ENVIRONMENT_ID: 'env_123',
    RAILWAY_HEALTHCHECK_URL: 'https://thumbgate-production.up.railway.app/health',
  }, { profiles: ['deploy'] });

  assert.equal(report.ok, true, JSON.stringify(report.errors));
  assert.deepEqual(report.requiredSecrets, ['RAILWAY_API_TOKEN']);
});

test('deploy policy does not use project-token rotation metadata for an API token', () => {
  const report = evaluateDeployPolicy({
    RAILWAY_API_TOKEN: 'api-token-fixture',
    RAILWAY_TOKEN_ROTATED_AT: isoDaysAgo(1),
    RAILWAY_PROJECT_ID: 'proj_123',
    RAILWAY_ENVIRONMENT_ID: 'env_123',
    RAILWAY_HEALTHCHECK_URL: 'https://thumbgate-production.up.railway.app/health',
  }, { profiles: ['deploy'] });

  assert.equal(report.ok, false);
  assert.ok(report.errors.some((error) => error.type === 'missing_rotation_timestamp'
    && error.name === 'RAILWAY_API_TOKEN_ROTATED_AT'), JSON.stringify(report.errors));
});

test('deploy policy rejects ambiguous Railway auth even when the project token is empty', () => {
  for (const projectToken of ['', 'stale-project-token-fixture']) {
    const report = evaluateDeployPolicy({
      RAILWAY_API_TOKEN: 'api-token-fixture',
      RAILWAY_API_TOKEN_ROTATED_AT: isoDaysAgo(1),
      RAILWAY_TOKEN: projectToken,
      RAILWAY_TOKEN_ROTATED_AT: isoDaysAgo(1),
      RAILWAY_PROJECT_ID: 'proj_123',
      RAILWAY_ENVIRONMENT_ID: 'env_123',
      RAILWAY_HEALTHCHECK_URL: 'https://thumbgate-production.up.railway.app/health',
    }, { profiles: ['deploy'] });

    assert.equal(report.ok, false);
    assert.ok(report.errors.some((error) => error.type === 'ambiguous_railway_auth'), JSON.stringify(report.errors));
  }
});

test('deploy policy rejects missing Railway credentials and expired API tokens', () => {
  const env = {
    RAILWAY_PROJECT_ID: 'proj_123',
    RAILWAY_ENVIRONMENT_ID: 'env_123',
    RAILWAY_HEALTHCHECK_URL: 'https://thumbgate-production.up.railway.app/health',
  };
  assert.equal(evaluateDeployPolicy(env, { profiles: ['deploy'] }).ok, false);
  const stale = evaluateDeployPolicy({
    ...env,
    RAILWAY_API_TOKEN: 'api-token-fixture',
    RAILWAY_API_TOKEN_ROTATED_AT: isoDaysAgo(91),
  }, { profiles: ['deploy'] });
  assert.ok(stale.errors.some((error) => error.type === 'stale_secret' && error.name === 'RAILWAY_API_TOKEN'), JSON.stringify(stale.errors));
});

test('deploy policy resolves canonical ThumbGate env names', () => {
  assert.equal(resolveEnvValue('THUMBGATE_API_KEY', { THUMBGATE_API_KEY: 'live_key' }), 'live_key');
  assert.equal(
    resolveEnvValue('THUMBGATE_PUBLIC_APP_ORIGIN', { THUMBGATE_PUBLIC_APP_ORIGIN: 'https://thumbgate.example.com' }),
    'https://thumbgate.example.com'
  );
});

test('deploy policy ignores unknown alias env names', () => {
  assert.equal(resolveEnvValue('THUMBGATE_API_KEY', { LEGACY_API_KEY: 'legacy_live_key' }), '');
  assert.equal(resolveEnvValue('THUMBGATE_PUBLIC_APP_ORIGIN', {}), 'https://thumbgate-production.up.railway.app');
  assert.equal(resolveEnvValue('THUMBGATE_BILLING_API_BASE_URL', {}), 'https://thumbgate-production.up.railway.app');
});

test('deploy policy warns when Stripe secret rotation passes the 30-day target', () => {
  const report = evaluateDeployPolicy({
    STRIPE_SECRET_KEY: 'sk_live_example',
    STRIPE_SECRET_KEY_ROTATED_AT: isoDaysAgo(42),
    STRIPE_WEBHOOK_SECRET: 'whsec_example',
    STRIPE_WEBHOOK_SECRET_ROTATED_AT: isoDaysAgo(42),
    THUMBGATE_PUBLIC_APP_ORIGIN: 'https://thumbgate-production.up.railway.app',
    THUMBGATE_BILLING_API_BASE_URL: 'https://billing.example.com',
  }, {
    profiles: ['billing'],
  });

  assert.equal(report.ok, true);
  assert.equal(report.errors.length, 0);
  assert.deepEqual(
    report.warnings.map((entry) => [entry.type, entry.name]),
    [
      ['secret_rotation_due', 'STRIPE_SECRET_KEY'],
      ['secret_rotation_due', 'STRIPE_WEBHOOK_SECRET'],
    ]
  );
  assert.match(formatReport(report), /Result: PASS[\s\S]*Warnings: 2[\s\S]*- WARNING: STRIPE_SECRET_KEY rotation is due/);
});

test('deploy policy fails Stripe webhook secret timestamps beyond the hard maximum', () => {
  const report = evaluateDeployPolicy({
    STRIPE_SECRET_KEY: 'sk_live_example',
    STRIPE_SECRET_KEY_ROTATED_AT: isoDaysAgo(3),
    STRIPE_WEBHOOK_SECRET: 'whsec_example',
    STRIPE_WEBHOOK_SECRET_ROTATED_AT: isoDaysAgo(120),
    THUMBGATE_PUBLIC_APP_ORIGIN: 'https://thumbgate-production.up.railway.app',
    THUMBGATE_BILLING_API_BASE_URL: 'https://billing.example.com',
  }, {
    profiles: ['billing'],
  });

  assert.equal(report.ok, false);
  assert.ok(report.errors.some((entry) => entry.type === 'stale_secret' && entry.name === 'STRIPE_WEBHOOK_SECRET'));
  assert.equal(report.warnings.length, 0);
  assert.match(formatReport(report), /Result: FAIL[\s\S]*STRIPE_WEBHOOK_SECRET is stale/);
});

test('Stripe secret key past the 90-day calendar age warns but does not block deploy (#6637)', () => {
  const env = {
    STRIPE_SECRET_KEY: 'sk_live_example',
    STRIPE_SECRET_KEY_ROTATED_AT: isoDaysAgo(120),
    STRIPE_WEBHOOK_SECRET: 'whsec_example',
    STRIPE_WEBHOOK_SECRET_ROTATED_AT: isoDaysAgo(3),
    RAILWAY_TOKEN: 'railway_token',
    RAILWAY_TOKEN_ROTATED_AT: isoDaysAgo(10),
    RAILWAY_PROJECT_ID: 'proj_123',
    RAILWAY_ENVIRONMENT_ID: 'env_123',
    RAILWAY_HEALTHCHECK_URL: 'https://thumbgate-production.up.railway.app/health',
    THUMBGATE_PUBLIC_APP_ORIGIN: 'https://thumbgate-production.up.railway.app',
    THUMBGATE_BILLING_API_BASE_URL: 'https://billing.example.com',
  };
  const report = evaluateDeployPolicy(env, { profiles: ['billing', 'deploy'] });
  assert.equal(report.ok, true, JSON.stringify(report.errors));
  assert.ok(!report.errors.some((entry) => entry.type === 'stale_secret' && entry.name === 'STRIPE_SECRET_KEY'));
  assert.ok(report.warnings.some((entry) => entry.type === 'secret_rotation_overdue' && entry.name === 'STRIPE_SECRET_KEY'));

  // Real checks stay fail-closed.
  const missing = evaluateDeployPolicy({ ...env, STRIPE_SECRET_KEY: '' }, { profiles: ['billing', 'deploy'] });
  assert.equal(missing.ok, false);
  assert.ok(missing.errors.some((entry) => entry.type === 'missing_secret' && entry.name === 'STRIPE_SECRET_KEY'));

  const noStamp = evaluateDeployPolicy({ ...env, STRIPE_SECRET_KEY_ROTATED_AT: '' }, { profiles: ['billing', 'deploy'] });
  assert.equal(noStamp.ok, false);
  assert.ok(noStamp.errors.some((entry) => entry.type === 'missing_rotation_timestamp'));

  const badStamp = evaluateDeployPolicy({ ...env, STRIPE_SECRET_KEY_ROTATED_AT: 'not-a-date' }, { profiles: ['billing', 'deploy'] });
  assert.equal(badStamp.ok, false);
  assert.ok(badStamp.errors.some((entry) => entry.type === 'invalid_rotation_timestamp'));

  for (const looseStamp of ['2024', 'March 5']) {
    const loose = evaluateDeployPolicy({ ...env, STRIPE_SECRET_KEY_ROTATED_AT: looseStamp }, { profiles: ['billing', 'deploy'] });
    assert.equal(loose.ok, false, `expected ${looseStamp} to fail strict ISO check`);
    assert.ok(loose.errors.some((entry) => entry.type === 'invalid_rotation_timestamp'));
  }

  const future = evaluateDeployPolicy({ ...env, STRIPE_SECRET_KEY_ROTATED_AT: isoDaysAgo(-5) }, { profiles: ['billing', 'deploy'] });
  assert.equal(future.ok, false);
  assert.ok(future.errors.some((entry) => entry.type === 'future_rotation_timestamp'));

  // Other credentials keep their calendar hard max.
  const staleRailway = evaluateDeployPolicy({ ...env, RAILWAY_TOKEN_ROTATED_AT: isoDaysAgo(120) }, { profiles: ['billing', 'deploy'] });
  assert.equal(staleRailway.ok, false);
  assert.ok(staleRailway.errors.some((entry) => entry.type === 'stale_secret' && entry.name === 'RAILWAY_TOKEN'));
});
