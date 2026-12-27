'use strict';

// One source of truth for product facts (config/product-facts.json). These tests fail when a public surface drifts
// from the facts, when a page sells something the facts say is not shipped, or when the facts stop using the four
// standard terms.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const facts = require('../scripts/product-facts');

const ROOT = path.join(__dirname, '..');
const data = facts.loadFacts();
const VERDICT_TERMS = /^(Denied|Warning|Advisory|Not caught|Not contained|Reply sent back once|Same as default)/;

test('every committed surface carries current product-facts blocks and no banned claim', () => {
  assert.deepEqual(facts.run({ write: false }), []);
});

test('listing manifests agree on ThumbGate identity, website and tested hosts', () => {
  const readJson = (file) => JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8'));
  const npm = readJson('package.json');
  const registry = readJson('server.json');
  const card = readJson('.well-known/mcp/server-card.json');
  const extension = readJson('plugins/vscode-extension/package.json');

  assert.equal(npm.name, 'thumbgate');
  assert.equal(npm.homepage, 'https://thumbgate.ai');
  assert.equal(registry.name, npm.mcpName);
  assert.equal(registry.title, 'ThumbGate');
  assert.equal(registry.websiteUrl, npm.homepage);
  // Zero-npm (AGENT-4186): the MCP Registry entry points at the hosted remote, not the npm package,
  // because the registry refuses to publish an npm package version that is not on npmjs.
  assert.equal(registry.packages, undefined, 'server.json must not list an npm package');
  assert.deepEqual(registry.remotes, [{ type: 'streamable-http', url: 'https://thumbgate.ai/mcp' }]);
  assert.equal(card.name, npm.name);
  assert.equal(card.homepage, npm.homepage);
  assert.equal(extension.name, npm.name);
  assert.equal(extension.displayName, registry.title);
  assert.equal(new URL(extension.homepage).origin, npm.homepage, 'the extension may add UTM tags but must point at the same site');
  assert.ok(data.listingCoverage.length <= 100, 'registry description limit');
  assert.equal(registry.description, data.listingCoverage);
  assert.equal(card.description, data.listingCoverage);
  assert.ok(extension.description.includes(data.listingCoverage));
});

test('every verdict starts with a standard term', () => {
  for (const row of data.capabilities) {
    assert.match(row.default, VERDICT_TERMS, `${row.id} default`);
    assert.match(row.strict, VERDICT_TERMS, `${row.id} strict`);
    assert.ok(['Shipped', 'Next release', 'Known limit', 'Pilot', 'Planned'].includes(row.status), `${row.id} status`);
    assert.doesNotMatch(`${row.default} ${row.strict}`, /\bhold|\bheld\b|\brefused\b/i, `${row.id}: say Warning or Denied, not hold`);
  }
  assert.deepEqual(data.terms.map((t) => t.term), ['Warning', 'Denied', 'Strict mode', 'Advisory']);
});

test('prices and free limits are read from code, never typed into the facts', () => {
  const offer = require('../scripts/commercial-offer');
  const limits = require('../scripts/rate-limiter');
  const raw = fs.readFileSync(path.join(ROOT, 'config', 'product-facts.json'), 'utf8');
  assert.doesNotMatch(raw, new RegExp(`\\$${offer.PRO_MONTHLY_PRICE_DOLLARS}\\b`));
  const plans = facts.renderBlock('plans', data, facts.commerce());
  assert.match(plans, new RegExp(`\\$${offer.PRO_MONTHLY_PRICE_DOLLARS}/month or \\$${offer.PRO_ANNUAL_PRICE_DOLLARS}/year`));
  assert.match(plans, new RegExp(`<td>${limits.FREE_TIER_MAX_GATES}</td>`));
});

test('FAQ JSON-LD on the guide says exactly what the visible FAQ says', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'guide.html'), 'utf8');
  const ld = html.match(/<!-- product-facts:faq-jsonld:start -->\s*<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
  assert.ok(ld, 'guide carries the generated FAQ JSON-LD');
  const parsed = JSON.parse(ld[1]);
  assert.equal(parsed['@type'], 'FAQPage');
  assert.equal(html.match(/"@type": "FAQPage"/g).length, 1, 'one FAQPage on the guide');
  for (const q of parsed.mainEntity) {
    const visibleAnswer = q.acceptedAnswer.text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    assert.ok(html.includes(`<p>${visibleAnswer}</p>`), `visible answer for "${q.name}"`);
  }
});

test('a drifted block or a banned claim fails the check', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-facts-'));
  try {
    for (const rel of new Set([...Object.keys(facts.SURFACES), ...data.bannedClaimSurfaces, 'package.json'])) {
      const src = path.join(ROOT, rel);
      if (!fs.existsSync(src)) continue;
      fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true });
      fs.copyFileSync(src, path.join(tmp, rel));
    }
    assert.deepEqual(facts.run({ root: tmp }), []);
    const guide = path.join(tmp, 'public', 'guide.html');
    fs.writeFileSync(guide, fs.readFileSync(guide, 'utf8').replace('>Denied<', '>Warning<'));
    fs.appendFileSync(path.join(tmp, 'public', 'pricing.html'), '\nLessons learned on one seat propagate to all seats.\n');
    const problems = facts.run({ root: tmp });
    assert.ok(problems.some((p) => p.includes('guide.html') && p.includes('out of date')), problems.join('\n'));
    assert.ok(problems.some((p) => p.includes('pricing.html') && p.includes('banned claim')), problems.join('\n'));
    facts.run({ root: tmp, write: true });
    const after = facts.run({ root: tmp });
    assert.ok(!after.some((p) => p.includes('out of date')), `--write repairs the drift on disk:\n${after.join('\n')}`);
    assert.ok(after.some((p) => p.includes('pricing.html') && p.includes('banned claim')), '--write never hides a banned claim');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('nothing listed as not shipped is described as available on buyer pages', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-facts-ns-'));
  try {
    for (const rel of new Set([...Object.keys(facts.SURFACES), ...data.bannedClaimSurfaces, 'package.json'])) {
      const src = path.join(ROOT, rel);
      if (!fs.existsSync(src)) continue;
      fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true });
      fs.copyFileSync(src, path.join(tmp, rel));
    }
    assert.deepEqual(facts.run({ root: tmp }), [], 'the real pages name not-shipped items only to say so');
    for (const item of data.notShipped) {
      const page = path.join(tmp, 'public', 'pricing.html');
      const original = fs.readFileSync(page, 'utf8');
      for (const claim of [
        `${item[0].toUpperCase()}${item.slice(1)} are available on Pro.`,
        `${item} are available on Pro with no extra setup.`,
        `No extra setup is needed: ${item} are available on Pro.`,
        `${item} are available on Pro, not available on Free.`,
        `${item[0].toUpperCase()}${item.slice(1)} are not available on Free, but are available on Pro.`,
      ]) {
        fs.appendFileSync(page, `\n<p>${claim}</p>\n`);
        assert.ok(facts.run({ root: tmp }).some((p) => p.includes('pricing.html') && p.includes(item)), `"${claim}" fails the check`);
        fs.writeFileSync(page, original);
      }
      for (const honest of [`${item[0].toUpperCase()}${item.slice(1)} are not shipped.`, `Not shipped in any plan: ${item}.`, `There are no ${item} yet.`]) {
        fs.appendFileSync(page, `\n<p>${honest}</p>\n`);
        assert.deepEqual(facts.run({ root: tmp }), [], `"${honest}" passes`);
        fs.writeFileSync(page, original);
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  const pricing = fs.readFileSync(path.join(ROOT, 'public', 'pricing.html'), 'utf8');
  assert.doesNotMatch(pricing, /<td>Coming<\/td>/, 'pricing does not sell the roadmap as table rows');
});

test('the pricing page shows the same first-charge block as the homepage, inside the Pro card', () => {
  assert.ok(facts.SURFACES['public/pricing.html'].includes('pro-charge'));
  const block = (rel) => {
    const html = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const m = html.match(/<!-- product-facts:pro-charge:start -->([\s\S]*?)<!-- product-facts:pro-charge:end -->/);
    assert.ok(m, `${rel} has a pro-charge block`);
    return { html, inner: m[1], at: m.index };
  };
  const home = block('public/index.html');
  const pricing = block('public/pricing.html');
  assert.equal(pricing.inner, home.inner);
  assert.match(pricing.inner, /full refund within 7 days of your first charge/);
  const card = pricing.html.indexOf('id="enterprise-gate"');
  assert.ok(card !== -1 && card < pricing.at && pricing.at < pricing.html.indexOf('</aside>', card), 'the block sits inside the Pro card');
});
