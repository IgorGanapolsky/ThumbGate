'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const boundary = JSON.parse(read('docs/business/open-core-boundary.json'));

test('every paid surface is enforced by the hosted server, never by a local check', () => {
  assert.ok(boundary.paid.length > 0);
  for (const surface of boundary.paid) {
    assert.equal(surface.enforcement, 'server', surface.id + ' must be server-enforced');
    assert.ok(['pro', 'team', 'enterprise'].includes(surface.tier), surface.id + ' has an unknown tier');
  }
});

test('free surfaces point at files that ship in the public repo', () => {
  for (const surface of boundary.free) {
    for (const rel of surface.paths || []) {
      assert.ok(fs.existsSync(path.join(ROOT, rel)), surface.id + ' lists missing path ' + rel);
    }
  }
});

test('no surface is both free and paid', () => {
  const free = new Set(boundary.free.map((s) => s.id));
  for (const surface of boundary.paid) assert.ok(!free.has(surface.id), surface.id + ' is on both sides');
});

test('the runtime stays MIT, matching package.json and the README promise', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.equal(boundary.license.runtime, 'MIT');
  assert.equal(pkg.license, 'MIT');
  assert.equal(pkg.name, boundary.license.package);
});

test('MOAT.md and the commercialization strategy point at the same boundary', () => {
  const moat = read('docs/MOAT.md');
  const strategy = read('docs/business/COMMERCIALIZATION_STRATEGY.md');
  assert.match(moat, /docs\/business\/open-core-boundary\.json/);
  assert.match(moat, /open core, paid at the server/i);
  assert.match(strategy, /docs\/business\/open-core-boundary\.json/);
  assert.match(moat, /not the moat surface/i);
});

test('docs do not claim paid hosted surfaces are generally available before they ship', () => {
  const notGa = boundary.paid.filter((s) => s.status === 'not-ga');
  if (notGa.length === 0) return;
  assert.match(read('docs/MOAT.md'), /not generally available/i);
});
