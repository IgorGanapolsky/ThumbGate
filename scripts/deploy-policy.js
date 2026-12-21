#!/usr/bin/env node
'use strict';

const { DEFAULT_PUBLIC_APP_ORIGIN, normalizeOrigin } = require('./hosted-config');

const SECRET_POLICY = {
  THUMBGATE_API_KEY: { rotatedAtEnv: 'THUMBGATE_API_KEY_ROTATED_AT', maxAgeDays: 30 },
  STRIPE_SECRET_KEY: {
    rotatedAtEnv: 'STRIPE_SECRET_KEY_ROTATED_AT',
    warnAgeDays: 30,
    // Calendar age alone never blocks a deploy (standing rule: rotate only on a
    // confirmed leak). Past maxAgeDays the check warns instead of failing.
    maxAgeDays: 90,
    calendarAgeBlocksDeploy: false,
  },
  STRIPE_WEBHOOK_SECRET: {
    rotatedAtEnv: 'STRIPE_WEBHOOK_SECRET_ROTATED_AT',
    warnAgeDays: 30,
    maxAgeDays: 90,
  },
  RAILWAY_TOKEN: { rotatedAtEnv: 'RAILWAY_TOKEN_ROTATED_AT', maxAgeDays: 90 },
  RAILWAY_API_TOKEN: { rotatedAtEnv: 'RAILWAY_API_TOKEN_ROTATED_AT', maxAgeDays: 90 },
  GITHUB_MARKETPLACE_WEBHOOK_SECRET: {
    rotatedAtEnv: 'GITHUB_MARKETPLACE_WEBHOOK_SECRET_ROTATED_AT',
    maxAgeDays: 90,
  },
};

const PROFILE_DEFS = {
  runtime: {
    requiredSecrets: ['THUMBGATE_API_KEY'],
    requiredVars: [],
  },
  billing: {
    requiredSecrets: ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET'],
    requiredVars: ['THUMBGATE_PUBLIC_APP_ORIGIN', 'THUMBGATE_BILLING_API_BASE_URL'],
  },
  deploy: {
    requiredSecrets: ['RAILWAY_TOKEN'],
    requiredVars: [
      'RAILWAY_PROJECT_ID',
      'RAILWAY_ENVIRONMENT_ID',
      'RAILWAY_HEALTHCHECK_URL',
      'THUMBGATE_PUBLIC_APP_ORIGIN',
      'THUMBGATE_BILLING_API_BASE_URL',
    ],
  },
  github_marketplace: {
    requiredSecrets: ['GITHUB_MARKETPLACE_WEBHOOK_SECRET'],
    requiredVars: [],
  },
};

function resolveEnvValue(name, env = process.env) {
  const value = String(env[name] || '').trim();
  if (value) {
    return value;
  }

  if (name === 'THUMBGATE_PUBLIC_APP_ORIGIN') {
    return DEFAULT_PUBLIC_APP_ORIGIN;
  }

  if (name === 'THUMBGATE_BILLING_API_BASE_URL') {
    return resolveEnvValue('THUMBGATE_PUBLIC_APP_ORIGIN', env);
  }

  return '';
}

const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/;

function parseTimestamp(value) {
  if (!value || typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (!ISO_TIMESTAMP_RE.test(trimmed)) {
    return null;
  }
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }
  return parsed;
}

function getAgeDays(timestamp, now = new Date()) {
  return Math.floor((now.getTime() - timestamp.getTime()) / 86_400_000);
}

function isAbsoluteHttpUrl(value) {
  if (!value || typeof value !== 'string') {
    return false;
  }
  try {
    const parsed = new URL(value);
    return /^https?:$/.test(parsed.protocol);
  } catch {
    return false;
  }
}

function normalizeProfiles(profiles) {
  const unique = new Set();
  for (const profile of profiles || []) {
    const trimmed = String(profile || '').trim();
    if (!trimmed) {
      continue;
    }
    if (!PROFILE_DEFS[trimmed]) {
      throw new Error(`Unknown deploy policy profile: ${trimmed}`);
    }
    unique.add(trimmed);
  }
  return Array.from(unique);
}

function collectRequiredItems(profiles, key) {
  const items = new Set();
  for (const profile of profiles) {
    for (const value of PROFILE_DEFS[profile][key]) {
      items.add(value);
    }
  }
  return Array.from(items);
}

function evaluateDeployPolicy(env = process.env, { profiles = ['runtime'], now = new Date() } = {}) {
  const selectedProfiles = normalizeProfiles(profiles);
  const requiredSecrets = collectRequiredItems(selectedProfiles, 'requiredSecrets');
  const requiredVars = collectRequiredItems(selectedProfiles, 'requiredVars');
  const errors = [];
  const warnings = [];

  if (selectedProfiles.includes('deploy')) {
    if (Object.hasOwn(env, 'RAILWAY_API_TOKEN') && Object.hasOwn(env, 'RAILWAY_TOKEN')) {
      errors.push({
        type: 'ambiguous_railway_auth',
        name: 'RAILWAY_API_TOKEN',
        message: 'Export only RAILWAY_API_TOKEN or RAILWAY_TOKEN; even an empty project token overrides API authentication',
      });
    }
    if (resolveEnvValue('RAILWAY_API_TOKEN', env)) {
      requiredSecrets[requiredSecrets.indexOf('RAILWAY_TOKEN')] = 'RAILWAY_API_TOKEN';
    }
  }

  for (const name of requiredVars) {
    const value = resolveEnvValue(name, env);
    if (!value) {
      errors.push({ type: 'missing_variable', name, message: `${name} is required` });
      continue;
    }

    if ((name.endsWith('_ORIGIN') || name.endsWith('_BASE_URL')) && !normalizeOrigin(value)) {
      errors.push({ type: 'invalid_origin', name, message: `${name} must be an absolute http(s) origin` });
    }

    if (name === 'RAILWAY_HEALTHCHECK_URL' && !isAbsoluteHttpUrl(value)) {
      errors.push({ type: 'invalid_url', name, message: `${name} must be an absolute http(s) URL` });
    }
  }

  for (const name of requiredSecrets) {
    const secretValue = resolveEnvValue(name, env);
    if (!secretValue.trim()) {
      errors.push({ type: 'missing_secret', name, message: `${name} is required` });
      continue;
    }

    const policy = SECRET_POLICY[name];
    if (!policy) {
      continue;
    }

    const rotatedAtRaw = resolveEnvValue(policy.rotatedAtEnv, env);
    if (!rotatedAtRaw) {
      errors.push({
        type: 'missing_rotation_timestamp',
        name: policy.rotatedAtEnv,
        message: `${policy.rotatedAtEnv} is required for ${name}`,
      });
      continue;
    }

    const rotatedAt = parseTimestamp(rotatedAtRaw);
    if (!rotatedAt) {
      errors.push({
        type: 'invalid_rotation_timestamp',
        name: policy.rotatedAtEnv,
        message: `${policy.rotatedAtEnv} must be a valid ISO timestamp`,
      });
      continue;
    }

    const ageDays = getAgeDays(rotatedAt, now);
    if (ageDays < 0) {
      errors.push({
        type: 'future_rotation_timestamp',
        name: policy.rotatedAtEnv,
        message: `${policy.rotatedAtEnv} cannot be in the future`,
      });
      continue;
    }

    if (ageDays > policy.maxAgeDays && policy.calendarAgeBlocksDeploy === false) {
      warnings.push({
        type: 'secret_rotation_overdue',
        name,
        message: `${name} is past the ${policy.maxAgeDays}d calendar age (${ageDays}d old); deploy not blocked by calendar age alone. Rotate only if a leak is confirmed`,
      });
    } else if (ageDays > policy.maxAgeDays) {
      errors.push({
        type: 'stale_secret',
        name,
        message: `${name} is stale (${ageDays}d old, max ${policy.maxAgeDays}d)`,
      });
    } else if (policy.warnAgeDays != null && ageDays > policy.warnAgeDays) {
      warnings.push({
        type: 'secret_rotation_due',
        name,
        message: `${name} rotation is due (${ageDays}d old, target ${policy.warnAgeDays}d, hard max ${policy.maxAgeDays}d)`,
      });
    }
  }

  return {
    ok: errors.length === 0,
    checkedAt: now.toISOString(),
    profiles: selectedProfiles,
    requiredSecrets,
    requiredVars,
    errors,
    warnings,
  };
}

function formatReport(report) {
  const lines = [];
  lines.push(`Deploy Policy Check @ ${report.checkedAt}`);
  lines.push(`Profiles: ${report.profiles.join(', ') || 'none'}`);
  lines.push(`Result: ${report.ok ? 'PASS' : 'FAIL'}`);
  lines.push(`Secrets checked: ${report.requiredSecrets.length}`);
  lines.push(`Variables checked: ${report.requiredVars.length}`);
  if (report.warnings.length) {
    lines.push(`Warnings: ${report.warnings.length}`);
    lines.push('');
    for (const warning of report.warnings) {
      lines.push(`- WARNING: ${warning.message}`);
    }
  }
  if (report.errors.length) {
    if (!report.warnings.length) {
      lines.push('');
    }
    for (const error of report.errors) {
      lines.push(`- ${error.message}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

function parseArgs(argv) {
  const args = new Set(argv);
  const profileArg = argv.find((value) => value.startsWith('--profiles='));
  const profiles = profileArg
    ? profileArg.slice('--profiles='.length).split(',').map((value) => value.trim()).filter(Boolean)
    : ['runtime', 'billing', 'deploy'];
  return {
    json: args.has('--json'),
    profiles,
  };
}

function runCli(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  const report = evaluateDeployPolicy(process.env, { profiles: options.profiles });

  if (options.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(formatReport(report));
  }

  if (!report.ok) {
    process.exit(1);
  }
}

module.exports = {
  SECRET_POLICY,
  PROFILE_DEFS,
  parseTimestamp,
  getAgeDays,
  resolveEnvValue,
  evaluateDeployPolicy,
  formatReport,
};

if (require.main === module) {
  runCli();
}
