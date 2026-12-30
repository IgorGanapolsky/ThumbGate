'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

test('AGENT-4753: root plugin.json matches package version and valid Agent Plugin schema', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const plugin = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugin.json'), 'utf8'));
  assert.equal(plugin.name, 'thumbgate');
  assert.equal(plugin.version, pkg.version);
  assert.equal(plugin.license, 'MIT');
  assert.equal(plugin.homepage, 'https://thumbgate.ai');
  assert.equal(plugin.repository, 'https://github.com/IgorGanapolsky/ThumbGate');
});

test('AGENT-4753: README exposes dark/light CTA cards, agy plugin install, and Antigravity harness adapter', () => {
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  assert.match(readme, /docs\/media\/cta-break-it-dark\.svg/);
  assert.match(readme, /docs\/media\/cta-calculator-dark\.svg/);
  assert.match(readme, /agy plugin install https:\/\/github\.com\/IgorGanapolsky\/ThumbGate/);
  assert.match(readme, /npx skills add IgorGanapolsky\/ThumbGate/);
  assert.match(readme, /\.\/docs\/harness\/antigravity\.md/);
  for (const rel of [
    'docs/harness/antigravity.md',
    'docs/media/cta-break-it-dark.svg',
    'docs/media/cta-break-it-light.svg',
    'docs/media/cta-calculator-dark.svg',
    'docs/media/cta-calculator-light.svg',
  ]) {
    assert.ok(fs.existsSync(path.join(ROOT, rel)), `missing ${rel}`);
  }
});
