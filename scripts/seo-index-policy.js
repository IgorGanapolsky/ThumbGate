'use strict';

// Which public pages search engines should not index (config/seo-index-policy.json).
// The pages stay online; the server adds X-Robots-Tag: noindex, follow and the sitemap leaves them out.
const fs = require('node:fs');
const path = require('node:path');

const POLICY_PATH = path.join(__dirname, '..', 'config', 'seo-index-policy.json');

function normalizePagePath(pathname) {
  let p = String(pathname || '/').toLowerCase().split('?')[0].split('#')[0];
  if (p.length > 1) p = p.replace(/\/+$/, '');
  return p.replace(/\.html$/, '') || '/';
}

function loadPolicy(policyPath = POLICY_PATH) {
  const policy = JSON.parse(fs.readFileSync(policyPath, 'utf8'));
  const reasons = new Map();
  for (const group of policy.groups || []) {
    for (const p of group.paths || []) reasons.set(normalizePagePath(p), group.reason);
  }
  // An alias serves a pruned page's content under another URL, so it carries the same noindex.
  for (const [alias, target] of Object.entries(policy.aliases || {})) {
    if (alias.startsWith('$')) continue;
    const reason = reasons.get(normalizePagePath(target));
    if (reason) reasons.set(normalizePagePath(alias), `${reason} (alias of ${target})`);
  }
  return reasons;
}

let cached = null;
function noindexReasons() {
  if (!cached) {
    try { cached = loadPolicy(); } catch { cached = new Map(); }
  }
  return cached;
}

function isNoindexPath(pathname) {
  return noindexReasons().has(normalizePagePath(pathname));
}

module.exports = { POLICY_PATH, normalizePagePath, loadPolicy, isNoindexPath, noindexReasons };
