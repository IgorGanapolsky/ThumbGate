'use strict';

// DXC Frontier Code Assurance (Nov 24 2026) ideas: the pilot page explains how a pilot runs
// (one repo, the team decides, an evidence report, a day-14 decision) and a learn page positions the gate.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('pilot page explains how the pilot runs, using the shipped inventory report', () => {
  const page = read('public/pilot.html');
  assert.match(page, /id="how-the-pilot-runs"/);
  const steps = page.match(/<ol class="steps">([\s\S]*?)<\/ol>/);
  assert.ok(steps, 'the pilot has an ordered setup and review process');
  assert.match(steps[1], /Start with one repo and one agent\./);
  assert.match(steps[1], /href="\/install#claude-code-plugin">Claude Code plugin<\/a>/);
  assert.match(steps[1], /href="\/install">setup for other agents<\/a>/);
  assert.doesNotMatch(steps[1], /thumbgate init/i);
  assert.match(steps[1], /Decide at day 14\./);
  assert.match(steps[1], /thumbgate inventory/);
  // The report the page promises is a real, packaged module.
  const pkg = JSON.parse(read('package.json'));
  assert.ok(pkg.files.includes('scripts/agent-action-inventory.js'));
  const { buildInventory, renderInventoryText } = require('../scripts/agent-action-inventory');
  assert.equal(typeof buildInventory, 'function');
  assert.equal(typeof renderInventoryText, 'function');
  // The form still posts to the intake route.
  assert.match(page, /action="\/v1\/intake\/pilot-request"/);
});

test('DXC learn page is linked from the hub and sitemap, and disclaims any partnership', () => {
  const slug = 'dxc-frontier-code-assurance-ai-written-code';
  const page = read(`public/learn/${slug}.html`);
  assert.match(page, new RegExp(`rel="canonical" href="https://thumbgate.ai/learn/${slug}"`));
  assert.match(page, /ThumbGate is not a DXC partner/);
  assert.match(page, /href="\/pilot\?utm_source=learn/);
  assert.ok(read('public/learn.html').includes(`href="/learn/${slug}"`));
  assert.ok(read('src/api/server.js').includes(`'/learn/${slug}'`));
});

test('pilot page keeps the shared width constraint on header, main and footer', () => {
  const page = read('public/pilot.html');
  assert.match(page, /header, main, footer \{ width:min\(1040px,calc\(100% - 32px\)\); margin:0 auto; \}/);
});
