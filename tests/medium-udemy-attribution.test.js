'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

test('tg-analytics tracks Medium, Instagram /sneak, and Udemy funnel landing paths without bucketing them as other', () => {
  const js = fs.readFileSync(path.join(ROOT, 'public', 'tg-analytics.js'), 'utf8');
  for (const route of [
    '/sneak',
    '/tiktok-demo',
    '/break-it',
    '/calculator',
    '/graph',
    '/demo',
    '/learn/how-we-test-whether-learned-rules-help',
    '/learn/compromised-vendor-phishing-ai-agents',
  ]) {
    assert.ok(js.includes(`'${route}'`), `tg-analytics.js allowlist missing ${route}`);
  }
});

test('/udemy matches current Udemy course title and benchmark learn page loads tg-analytics', () => {
  const udemy = fs.readFileSync(path.join(ROOT, 'public', 'udemy.html'), 'utf8');
  assert.match(udemy, /Claude Code Guardrails: Teach Your AI Coding Agent Once/);
  assert.doesNotMatch(udemy, /Feedback Loops &amp; Receipts|Feedback Loops & Receipts/);

  const learn = fs.readFileSync(path.join(ROOT, 'public', 'learn', 'how-we-test-whether-learned-rules-help.html'), 'utf8');
  assert.match(learn, /<script src="\/tg-analytics\.js"><\/script>/);
  assert.match(learn, /window\.tgPostHog/);
});
