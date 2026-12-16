'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const PKG_ROOT = path.join(__dirname, '..');
const README_PATH = path.join(PKG_ROOT, 'README.md');
const DISTRIBUTION_DOC_PATH = path.join(PKG_ROOT, 'docs', 'PLUGIN_DISTRIBUTION.md');
const PRO_WORKFLOW_PATH = path.join(PKG_ROOT, '.github', 'workflows', 'publish-npm-pro.yml');
const EMBEDDED_PRO_DIR = path.join(PKG_ROOT, 'pro');
const SONAR_PROJECT_PATH = path.join(PKG_ROOT, 'sonar-project.properties');

// Docs cleanup 2/3 (#6475) dropped the private repo's URL: public readers get a 404 there. The docs still name it.
test('public docs explain the private staging repo without sending readers to a private URL', () => {
  const readme = fs.readFileSync(README_PATH, 'utf8') + '\n' + fs.readFileSync(path.join(PKG_ROOT, 'docs', 'README-DETAILS.md'), 'utf8');
  const distributionDoc = fs.readFileSync(DISTRIBUTION_DOC_PATH, 'utf8');
  assert.match(readme, /ThumbGate-Core \(staging\)[^\n]*not needed to run ThumbGate/i);
  assert.doesNotMatch(readme + '\n' + distributionDoc, /github\.com\/IgorGanapolsky\/ThumbGate-Core\b/i);
  assert.match(distributionDoc, /private `ThumbGate-Core` repo/i);
});

test('public repo no longer embeds the Pro package subtree', () => {
  assert.equal(fs.existsSync(EMBEDDED_PRO_DIR), false, 'public repo should not ship a pro/ subtree');
});

test('public repo no longer publishes the Pro package', () => {
  assert.equal(fs.existsSync(PRO_WORKFLOW_PATH), false, 'public repo should not own Pro npm publishing');
});

test('public repo scanning config no longer references the deleted pro subtree', () => {
  const sonarConfig = fs.readFileSync(SONAR_PROJECT_PATH, 'utf8');
  assert.doesNotMatch(sonarConfig, /\*\*\/pro\/\*\*/);
});
