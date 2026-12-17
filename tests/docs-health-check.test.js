'use strict';

// Docs health: the repo's docs must pass, and each check must catch the rot it exists for.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const { checkDocs, checkLinks, checkCommands, checkPrices, checkWording } = require('../scripts/docs-health-check');
const { knownCommandNames } = require('../scripts/generate-cli-reference');
const offer = require('../scripts/commercial-offer');
const facts = require('../scripts/product-facts');

const commerce = {
  pro: { mo: String(offer.PRO_MONTHLY_PRICE_DOLLARS), yr: String(offer.PRO_ANNUAL_PRICE_DOLLARS) },
  team: { mo: String(offer.TEAM_MONTHLY_PRICE_DOLLARS), yr: offer.TEAM_ANNUAL_PRICE_DOLLARS ? String(offer.TEAM_ANNUAL_PRICE_DOLLARS) : null },
  freeRules: String(facts.commerce().freeRules),
};

test('the docs in this repo pass the health check', () => {
  const report = checkDocs();
  const shown = report.problems.slice(0, 10).map((p) => p.file + ' [' + p.check + '] ' + p.detail).join('\n');
  assert.equal(report.ok, true, shown);
  assert.ok(report.userFacing.includes('docs/GUIDE.md'));
});

test('a relative link to a missing file fails, an existing one passes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-health-'));
  fs.mkdirSync(path.join(dir, 'docs'));
  fs.writeFileSync(path.join(dir, 'docs', 'here.md'), '# here\n');
  const text = '[ok](here.md) [gone](missing.md) [web](https://example.com) and code: ' + String.fromCharCode(96) + '[x](nope.md)' + String.fromCharCode(96);
  const problems = checkLinks(dir, 'docs/a.md', text);
  assert.deepEqual(problems.map((p) => p.detail), ['missing link target missing.md']);
});

test('a historical design may link a changeset that a release consumed; other docs may not', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-health-'));
  fs.mkdirSync(path.join(dir, 'docs', 'designs'), { recursive: true });
  const text = '[release note](../../.changeset/consumed.md)';
  assert.deepEqual(checkLinks(dir, 'docs/designs/x.md', text), []);
  const other = checkLinks(dir, 'docs/guide/x.md', text);
  assert.deepEqual(other.map((p) => p.detail), ['missing link target ../../.changeset/consumed.md']);
});

test('a CLI command the CLI does not route fails', () => {
  const known = knownCommandNames(ROOT);
  assert.ok(known.has('status'));
  const fence = String.fromCharCode(96).repeat(3);
  const text = fence + 'bash\nnpx thumbgate status\nnpx thumbgate definitely-not-a-command\nnpm view thumbgate dist-tags\n' + fence + '\n';
  const problems = checkCommands('docs/a.md', text, known);
  assert.deepEqual(problems.map((p) => p.detail), ['unknown CLI command: thumbgate definitely-not-a-command']);
});

test('a Pro, Team or Free-rule figure that differs from the code fails', () => {
  const good = 'Pro is $' + offer.PRO_MONTHLY_PRICE_DOLLARS + '/mo. Team is $' + offer.TEAM_MONTHLY_PRICE_DOLLARS + '/user/mo. Free includes ' + commerce.freeRules + ' learned rules.';
  assert.deepEqual(checkPrices('README.md', good, commerce), []);
  const bad = 'Pro is $12/mo. Team is $99/user/mo. Free includes 50 learned rules.';
  assert.equal(checkPrices('README.md', bad, commerce).length, 3);
});

test('every price in a combined offer is checked, including the annual one', () => {
  const ok = '**Pro:** $' + offer.PRO_MONTHLY_PRICE_DOLLARS + '/mo or $' + offer.PRO_ANNUAL_PRICE_DOLLARS + '/yr.';
  assert.deepEqual(checkPrices('README.md', ok, commerce), []);
  const bad = checkPrices('README.md', '**Pro:** $' + offer.PRO_MONTHLY_PRICE_DOLLARS + '/mo or $999/yr.', commerce);
  assert.equal(bad.length, 1);
  assert.match(bad[0].detail, /\$999/);
});

test('banned wording fails anywhere', () => {
  for (const phrase of ['ThumbGate is NIST compliant', 'CrowdStrike recommended', 'it prevents prompt injection']) {
    assert.equal(checkWording('docs/a.md', phrase, [], false).length, 1, phrase);
  }
  assert.deepEqual(checkWording('docs/a.md', 'ThumbGate checks tool calls.', [], false), []);
});

test('a real price with the wrong billing period fails', () => {
  const swapped = 'Pro is $' + offer.PRO_ANNUAL_PRICE_DOLLARS + '/mo or $' + offer.PRO_MONTHLY_PRICE_DOLLARS + '/yr.';
  assert.equal(checkPrices('README.md', swapped, commerce).length, 2);
  if (offer.TEAM_ANNUAL_PRICE_DOLLARS) {
    assert.equal(checkPrices('README.md', 'Team is $' + offer.TEAM_ANNUAL_PRICE_DOLLARS + '/user/mo.', commerce).length, 1);
    assert.deepEqual(checkPrices('README.md', 'Team is $' + offer.TEAM_MONTHLY_PRICE_DOLLARS + '/user/mo or $' + offer.TEAM_ANNUAL_PRICE_DOLLARS + '/user/yr.', commerce), []);
    const wrongAnnual = checkPrices('README.md', 'Team is $' + offer.TEAM_MONTHLY_PRICE_DOLLARS + '/user/mo or $999/user/yr.', commerce);
    assert.equal(wrongAnnual.length, 1);
    assert.match(wrongAnnual[0].detail, /annual price \$999/);
    assert.equal(checkPrices('README.md', 'Team is $' + offer.TEAM_MONTHLY_PRICE_DOLLARS + '/seat/mo, billed $999/user/yr.', commerce).length, 1);
  }
});
