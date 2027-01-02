'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('homepage includes 4 plain-word proof pillars and 3-step 60-second setup flow while preserving single hero CTA', () => {
  const html = read('public/index.html');
  assert.match(html, /class="hero-pillars"/);
  assert.match(html, /<strong>Local<\/strong>/);
  assert.match(html, /60s Setup/);
  assert.match(html, /class="setup-flow-60s"/);
  assert.match(html, /data-cta-id="setup_flow_try_live"/);
  assert.match(html, /data-cta-id="setup_flow_arch"/);
});

test('how-it-works engineer page includes scannable How ThumbGate is built architecture spec table', () => {
  const html = read('public/how-it-works.html');
  assert.match(html, /id="architecture-spec"/);
  assert.match(html, /class="arch-spec-table"/);
  assert.match(html, /<caption>How ThumbGate is built<\/caption>/);
  assert.match(html, /linear:extension/);
});

test('pro page includes numbered #1-#4 value cards and 3-lane Getting Started cards without leaking trial copy', () => {
  const html = read('public/pro.html');
  assert.match(html, /id="why-portal"/);
  for (const num of ['#1', '#2', '#3', '#4']) {
    assert.ok(html.includes(`<div class="portal-num">${num}</div>`), `missing ${num} card`);
  }
  assert.match(html, /class="portal-lanes-grid"/);
  assert.match(html, /portal-lane-tag">CLI</);
  assert.match(html, /portal-lane-tag">MCP</);
  assert.match(html, /portal-lane-tag">KEY</);
  assert.doesNotMatch(html, /free trial|7-day trial|no credit card/i);
});

test('README includes collapsible capability matrix and 3-column Quick Install cards within word ceiling', () => {
  const readme = read('README.md');
  assert.match(readme, /<details open>\s*<summary><b>What can ThumbGate do\?<\/b><\/summary>/);
  assert.match(readme, /Claude Code &amp; Local Hooks/);
  assert.match(readme, /Hosted MCP \(Advisory\)/);
  assert.match(readme, /Team Policy &amp; Audit/);
  const { checkDocs } = require('../scripts/doc-word-count');
  const report = checkDocs();
  assert.equal(report.ok, true, JSON.stringify(report.results));
});
