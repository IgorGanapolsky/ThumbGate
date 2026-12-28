#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const {
  PRO_MONTHLY_PAYMENT_LINK,
  PRO_PRICE_LABEL,
  ENTERPRISE_PRICE_LABEL,
} = require('./commercial-offer');

const USAGE_FILE = path.join(process.env.HOME || '/tmp', '.thumbgate', 'usage-limits.json');

// ──────────────────────────────────────────────────────────
// Free tier: tight enough to create upgrade pressure after
// real usage. Captures and rules are capped so heavy users
// hit the wall within the first week, not the first quarter.
// ──────────────────────────────────────────────────────────
const FREE_TIER_LIMITS = {
  // No lifetime cap on thumbs (2026-12-01): a free install keeps learning; the 3 active learned rules are the paywall.
  capture_feedback:   { daily: 2,        lifetime: Infinity, label: 'feedback captures (2/day on free)' },
  prevention_rules:   { daily: 2,        lifetime: 3,        label: 'prevention rules generated (2/day on free)' },
  recall:             { daily: 0,        lifetime: 0,        label: 'recall queries (Pro only)' },
  search_lessons:     { daily: 0,        lifetime: 0,        label: 'lesson searches (Pro only)' },
  search_thumbgate:   { daily: 0,        lifetime: 0,        label: 'ThumbGate searches (Pro only)' },
  commerce_recall:    { daily: 0,        lifetime: 0,        label: 'commerce recalls (Pro only)' },
  export_dpo:         { daily: 0,        lifetime: 0,        label: 'DPO exports (Pro only)' },
  export_databricks:  { daily: 0,        lifetime: 0,        label: 'Databricks exports (Pro only)' },
  construct_context_pack: { daily: 3,    lifetime: Infinity,  label: 'context packs (3/day on free)' },
};

const FREE_TIER_MAX_GATES = 3; // 3 active prevention rules on free; Pro is unlimited

const UPGRADE_MESSAGE = `Pro: ${PRO_PRICE_LABEL} — every learned rule active, unlimited thumbs, recall, lesson search and exports (the local dashboard is free): ${PRO_MONTHLY_PAYMENT_LINK}\n  Details: npx thumbgate upgrade\n  Teams: ${ENTERPRISE_PRICE_LABEL} at https://thumbgate.ai/pilot.`;

const NOT_SAVED_NOTICE = 'This feedback was not saved.';

const PAYWALL_MESSAGES = {
  capture_feedback: `${NOT_SAVED_NOTICE} Free tier: 2 captures/day. Send it again after midnight UTC, or upgrade to capture unlimited.`,
  prevention_rules: 'Free tier includes 3 active prevention rules and 2 rule generations/day. Upgrade to Pro for unlimited rules.',
  recall: 'Recall is a Pro feature. Your past feedback is stored locally — upgrade to search and reuse it.',
  search_lessons: 'Lesson search is a Pro feature. Upgrade to find patterns in your agent\'s mistakes.',
  construct_context_pack: 'Free tier: 3 context packs/day. Upgrade to Pro for unlimited.',
  default: 'This feature requires Pro. Start Pro — card required; billed today.',
};

const TRIAL_DAYS = 7;

function getInstallAgeDays() {
  try {
    const { INSTALL_ID_PATH } = require('./cli-telemetry');
    if (!fs.existsSync(INSTALL_ID_PATH)) return null;
    // Use mtimeMs — birthtimeMs is unreliable on Linux (ext4 doesn't backdate creation time).
    // The install-id file is written once at install, so mtime == creation time in practice.
    const stat = fs.statSync(INSTALL_ID_PATH);
    const created = stat.mtimeMs || stat.birthtimeMs;
    if (!Number.isFinite(created) || created <= 0) return null;
    return (Date.now() - created) / (1000 * 60 * 60 * 24);
  } catch (_) {
    return null;
  }
}

function isInTrialPeriod() {
  if (process.env.CI || process.env.GITHUB_ACTIONS) return false;
  if (process.env.THUMBGATE_NO_TRIAL === '1') return false;
  const age = getInstallAgeDays();
  if (age === null) return false;
  if (age < 0.0007) return false; // <1 minute old — just-created install, not a real trial
  return age < TRIAL_DAYS;
}

// Marker keys and signed tokens are Pro only after verification (never by presence alone).
function isVerifiedOnlyKey(value) {
  try {
    return require('./license').isVerifiedOnlyKey(value);
  } catch (_) {
    const v = String(value || '').trim();
    return v.startsWith('tg_s_') || v.split('.').length === 3;
  }
}

function trialDaysRemaining() {
  const age = getInstallAgeDays();
  if (age === null) return 0;
  return Math.max(0, Math.ceil(TRIAL_DAYS - age));
}

// Paid Pro (or the maintainer's own machine), not counting the 7-day trial. Callers that word
// "you already have Pro" vs "your trial ends" need this, because a key activated during the
// trial still leaves isInTrialPeriod() true.
function resolveAuthContext(authContext) {
  if (authContext) return authContext;
  try {
    const scope = require('./feedback-scope').tenantDataScope();
    if (scope && scope.authContext) return scope.authContext;
  } catch (_) {}
  return null;
}

function isPaidPro(authContext) {
  const ctx = resolveAuthContext(authContext);
  if (ctx && ctx.tier === 'pro') return true;
  if (ctx && ctx.tier === 'free') return false;
  // 2026-12-20 IP moat fix: a THUMBGATE_API_KEY of any value, or THUMBGATE_NO_RATE_LIMIT=1,
  // used to unlock Pro. Pro now requires a verified license (signed Ed25519 entitlement,
  // or a legacy key format that scripts/license.js still accepts while entitlement
  // enforcement is off). Marker keys (tg_s_...) require a counted signed token.
  // No env flag and no test-runner exception grants Pro here; tests that need Pro set
  // a license-format key.
  // Creator/dogfooding bypass: when the owner has the dev secret + bypass
  // configured (env or ~/.config/thumbgate/dev.json), treat the install as Pro
  // so marketing nudges and rate limits stop firing on the maintainer's own
  // machine.
  try {
    const { isCreatorDev } = require('./pro-local-dashboard');
    if (isCreatorDev()) return true;
  } catch (_) {
    // pro-local-dashboard unavailable in this runtime — fall through to
    // license/free-tier handling rather than failing the check.
  }
  try {
    const { isProLicensed } = require('./license');
    if (isProLicensed()) return true;
  } catch (_) {}
  return false;
}

function isProTier(authContext) {
  const ctx = resolveAuthContext(authContext);
  if (ctx && ctx.tier === 'free') return false;
  if (isPaidPro(ctx)) return true;
  // 7-day reverse trial: new installs get full Pro access, then hit a clear
  // hosted-sync/unlimited-rules pay moment while the product is still fresh.
  if (isInTrialPeriod()) return true;
  return false;
}

function getUsageFile() {
  return module.exports.USAGE_FILE;
}

function loadUsage() {
  try {
    const f = getUsageFile();
    if (!fs.existsSync(f)) return {};
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch (_) {
    return {};
  }
}

function saveUsage(data) {
  const f = getUsageFile();
  const dir = path.dirname(f);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(f, JSON.stringify(data, null, 2) + '\n');
}

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Check and increment usage for a given action.
 * Now enforces LIFETIME limits in addition to daily limits.
 * Returns { allowed: true } or { allowed: false, message: string }
 */
function checkLimit(action, authContext) {
  const ctx = resolveAuthContext(authContext);
  if (isProTier(ctx)) return { allowed: true };

  const limitEntry = FREE_TIER_LIMITS[action];
  if (limitEntry == null) return { allowed: true };

  const dailyLimit = typeof limitEntry === 'object' ? limitEntry.daily : limitEntry;
  const lifetimeLimit = typeof limitEntry === 'object' ? limitEntry.lifetime : Infinity;

  const usage = loadUsage();
  const today = todayKey();

  // Reset daily counts if different day
  if (usage.date !== today) {
    usage.date = today;
    usage.counts = {};
  }

  usage.counts = usage.counts || {};
  usage.lifetime = usage.lifetime || {};

  const bucketKey = ctx && ctx.tenantId ? `${ctx.tenantId}:${action}` : action;
  const dailyCurrent = usage.counts[bucketKey] || 0;
  const lifetimeCurrent = usage.lifetime[bucketKey] || 0;

  const upgradeMessage = `Pro: ${PRO_PRICE_LABEL} — every learned rule active, unlimited thumbs, recall, lesson search and exports (the local dashboard is free): ${PRO_MONTHLY_PAYMENT_LINK}\n  Details: npx thumbgate upgrade\n  Teams: ${ENTERPRISE_PRICE_LABEL} at https://thumbgate.ai/pilot.`;

  // Check lifetime limit first (the hard wall)
  if (lifetimeLimit !== Infinity && lifetimeCurrent >= lifetimeLimit) {
    const paywallMsg = PAYWALL_MESSAGES[action] || PAYWALL_MESSAGES.default;
    return {
      allowed: false,
      message: `${paywallMsg}\n\n${upgradeMessage}`,
      used: lifetimeCurrent,
      limit: lifetimeLimit,
      limitType: 'lifetime',
    };
  }

  // Check daily limit
  if (dailyLimit !== Infinity && dailyCurrent >= dailyLimit) {
    const paywallMsg = PAYWALL_MESSAGES[action] || PAYWALL_MESSAGES.default;
    return {
      allowed: false,
      message: `Daily limit reached. ${paywallMsg}\n\n${upgradeMessage}`,
      used: dailyCurrent,
      limit: dailyLimit,
      limitType: 'daily',
    };
  }

  // Increment both counters
  usage.counts[bucketKey] = dailyCurrent + 1;
  usage.lifetime[bucketKey] = lifetimeCurrent + 1;
  saveUsage(usage);

  // With no total cap, the daily cap is the one the caller should show and warn about.
  const daily = lifetimeLimit === Infinity && dailyLimit !== Infinity;
  const limit = daily ? dailyLimit : lifetimeLimit;
  const used = daily ? dailyCurrent + 1 : lifetimeCurrent + 1;
  const remaining = limit === Infinity ? Infinity : limit - used;

  // Warn when approaching limit
  const warningThreshold = limit <= 3 ? 1 : Math.ceil(limit * 0.2);
  const isNearLimit = remaining <= warningThreshold && remaining > 0;

  return {
    allowed: true,
    used,
    limit,
    remaining,
    limitType: daily ? 'daily' : 'lifetime',
    warning: isNearLimit
      ? `${remaining} free ${limitEntry.label} remaining. Upgrade to Pro for unlimited.`
      : undefined,
  };
}

/**
 * Get current usage without incrementing.
 */
function getUsage(action, authContext) {
  if (isProTier(authContext)) return { count: 0, limit: Infinity, remaining: Infinity };

  const limitEntry = FREE_TIER_LIMITS[action];
  const lifetimeLimit = limitEntry == null ? Infinity : (typeof limitEntry === 'object' ? (limitEntry.lifetime ?? Infinity) : Infinity);
  const usage = loadUsage();

  const lifetimeCount = (usage.lifetime || {})[action] || 0;
  return { count: lifetimeCount, limit: lifetimeLimit, remaining: Math.max(0, lifetimeLimit - lifetimeCount) };
}

const PRO_REPEAT_URL = 'https://thumbgate.ai/pro';
const RULE_SECTION_SKIP = new Set([
  'High-Priority Contracts',
  'Rubric Failure Dimensions',
  'Root Cause Categories',
  'Repeated Failure Constraints',
]);

function scrubRepeatText(value) {
  return String(value || '')
    .replace(/\b[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}\b/g, '[redacted]')
    .replace(/\b(?:sk|ghp|github_pat|AKIA)[A-Za-z0-9_-]{8,}\b/g, '[redacted]')
    .replace(/\/Users\/[^\s]+/g, '[path]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140);
}

function proWouldHaveBlockedSentence(mistake) {
  const clean = scrubRepeatText(mistake);
  if (!clean) return null;
  return `Pro would have blocked this repeat: ${clean}. ${PRO_REPEAT_URL}`;
}

// One plain line shown the moment a free install learns a rule it cannot enforce (rule 4 and up).
const TEAM_PILOT_URL = 'https://thumbgate.ai/pilot?utm_source=cli&utm_medium=cap_upgrade';

// A repo with a CODEOWNERS file (or THUMBGATE_TEAM=1) is shared by a team, so the upgrade line also names the team pilot.
function looksLikeTeamRepo(cwd = process.cwd()) {
  const flag = String(process.env.THUMBGATE_TEAM || '').trim();
  if (/^(0|false|no|off)$/i.test(flag)) return false;
  if (/^(1|true|yes|on)$/i.test(flag)) return true;
  return ['CODEOWNERS', '.github/CODEOWNERS', 'docs/CODEOWNERS'].some((f) => {
    try { return fs.existsSync(path.join(cwd, f)); } catch { return false; }
  });
}

function capUpgradeLine(rule, maxActive = FREE_TIER_MAX_GATES, ruleNumber = null, options = {}) {
  const clean = scrubRepeatText(rule);
  if (!clean) return null;
  // With the rule's number the line says which one fell past the cap ("this was rule #4").
  const which = Number.isInteger(ruleNumber) && ruleNumber > maxActive
    ? `and this was rule #${ruleNumber}, so it is saved but not enforced`
    : 'so this one is not enforced';
  return `ThumbGate saved a new rule (${clean}), but Free keeps only ${maxActive} learned rules active, ${which}. Built-in blocks still apply. Pro keeps every learned rule active: ${PRO_REPEAT_URL}`
    + (options && options.team ? ` Rolling this out to a team? Request a team pilot: ${TEAM_PILOT_URL}` : '');
}

function droppedRepeatFromRulesMarkdown(markdown, maxActive = FREE_TIER_MAX_GATES) {
  const mistakes = [];
  for (const section of String(markdown || '').split(/\n## /)) {
    const title = section.replace(/^## /, '').split('\n')[0].trim();
    if (!title || RULE_SECTION_SKIP.has(title)) continue;
    if (!/^- Rule: /m.test(section) && !/^- Latest mistake: /m.test(section)) continue;
    const latest = (section.match(/^- Latest mistake: (.+)$/m) || [])[1];
    const rule = (section.match(/^- Rule: (.+)$/m) || [])[1];
    const text = scrubRepeatText(latest || rule || title);
    if (text) mistakes.push(text);
  }
  return mistakes.length > maxActive ? mistakes[maxActive] : null;
}

module.exports = {
  isPaidPro,
  checkLimit,
  getUsage,
  getInstallAgeDays,
  isProTier,
  isInTrialPeriod,
  trialDaysRemaining,
  loadUsage,
  saveUsage,
  todayKey,
  FREE_TIER_LIMITS,
  FREE_TIER_MAX_GATES,
  NOT_SAVED_NOTICE,
  TRIAL_DAYS,
  UPGRADE_MESSAGE,
  PAYWALL_MESSAGES,
  USAGE_FILE,
  proWouldHaveBlockedSentence,
  capUpgradeLine,
  looksLikeTeamRepo,
  TEAM_PILOT_URL,
  droppedRepeatFromRulesMarkdown,
  scrubRepeatText,
};
