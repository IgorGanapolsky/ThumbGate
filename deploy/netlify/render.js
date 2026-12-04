#!/usr/bin/env node
'use strict';
// Fill the marketing-page placeholders that src/api/server.js fills at request
// time (loadPublicMarketingTemplateHtml), so a deploy preview shows real
// prices and links instead of __PRO_PRICE_DOLLARS__. Uses the same
// hosted-config defaults as production and needs no npm install.
// Analytics stay off: previews must not count as thumbgate.ai traffic.
const fs = require('node:fs');
const path = require('node:path');
const { resolveHostedBillingConfig } = require('../../scripts/hosted-config');
const pkg = require('../../package.json');

const EVIDENCE_URL = 'https://github.com/IgorGanapolsky/ThumbGate/blob/main/docs/VERIFICATION_EVIDENCE.md';

function previewReplacements(config) {
  return {
    __PACKAGE_VERSION__: pkg.version,
    __APP_ORIGIN__: config.appOrigin,
    __CHECKOUT_ENDPOINT__: config.checkoutEndpoint,
    __CHECKOUT_FALLBACK_URL__: config.checkoutFallbackUrl,
    __PRO_PRICE_DOLLARS__: config.proPriceDollars,
    __PRO_PRICE_LABEL__: config.proPriceLabel,
    __SPRINT_DIAGNOSTIC_CHECKOUT_URL__: config.sprintDiagnosticCheckoutUrl,
    __WORKFLOW_SPRINT_CHECKOUT_URL__: config.workflowSprintCheckoutUrl,
    __SPRINT_DIAGNOSTIC_PRICE_DOLLARS__: config.sprintDiagnosticPriceDollars,
    __WORKFLOW_SPRINT_PRICE_DOLLARS__: config.workflowSprintPriceDollars,
    __GA_MEASUREMENT_ID__: '',
    __GA_BOOTSTRAP__: '',
    __GOOGLE_SITE_VERIFICATION_META__: '',
    __POSTHOG_API_KEY__: '',
    __SERVER_VISITOR_ID__: '',
    __SERVER_SESSION_ID__: '',
    __SERVER_ACQUISITION_ID__: '',
    __SERVER_TELEMETRY_CAPTURED__: 'false',
    __SERVER_ATTRIBUTION_SOURCE__: 'netlify_preview',
    __SERVER_UTM_SOURCE__: 'netlify_preview',
    __SERVER_UTM_MEDIUM__: 'preview',
    __SERVER_UTM_CAMPAIGN__: 'deploy_preview',
    __SERVER_UTM_CONTENT__: 'preview',
    __VERIFICATION_URL__: EVIDENCE_URL,
    __COMPATIBILITY_REPORT_URL__: EVIDENCE_URL,
    __AUTOMATION_REPORT_URL__: EVIDENCE_URL,
    __GTM_PLAN_URL__: 'https://github.com/IgorGanapolsky/ThumbGate/blob/main/docs/GO_TO_MARKET_REVENUE_WEDGE_2026-03.md',
    __GITHUB_URL__: 'https://github.com/IgorGanapolsky/ThumbGate',
    '<!-- __LANDING_SSO_BUTTONS__ -->': '',
  };
}

const PLAUSIBLE_TAG = /<script defer data-domain="[^"]*" src="https:\/\/plausible\.io\/js\/[^"]+"><\/script>/g;

function renderHtml(html, replacements) {
  let out = String(html);
  for (const [token, value] of Object.entries(replacements)) {
    out = out.split(token).join(String(value));
  }
  return out.replace(PLAUSIBLE_TAG, '');
}

function listHtml(dir) {
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...listHtml(full));
    else if (entry.name.endsWith('.html')) found.push(full);
  }
  return found;
}

function renderDir(dir, env = {}) {
  const replacements = previewReplacements(resolveHostedBillingConfig({}, env));
  let changed = 0;
  for (const file of listHtml(dir)) {
    const before = fs.readFileSync(file, 'utf8');
    const after = renderHtml(before, replacements);
    if (after !== before) {
      fs.writeFileSync(file, after);
      changed += 1;
    }
  }
  return changed;
}

module.exports = { previewReplacements, renderHtml, renderDir };

if (require.main === module) {
  const dir = path.resolve(process.argv[2] || 'dist');
  console.log(`netlify: rendered ${renderDir(dir)} html files in ${path.relative(process.cwd(), dir) || '.'}`);
}
