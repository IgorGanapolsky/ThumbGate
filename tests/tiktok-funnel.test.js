'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

test('/tiktok mobile funnel ships interactive Allow/Warn/Block test, laptop handoff, video demo, and PostHog loader without innerHTML', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'tiktok.html'), 'utf8');
  assert.match(html, /Would you let your AI agent run this\?/);
  assert.match(html, /\/media\/thumbgate-gate-demo\.mp4/);
  assert.match(html, /Email install command to my laptop/);
  assert.match(html, /utm_source=tiktok/);
  assert.match(html, /<script src="\/tg-analytics\.js"><\/script>/);
  assert.match(html, /window\.tgPostHog/);
  assert.doesNotMatch(html, /\.innerHTML\s*=/);

  const server = fs.readFileSync(path.join(ROOT, 'src', 'api', 'server.js'), 'utf8');
  assert.match(server, /pathname === '\/tiktok-demo'/);
  const analytics = fs.readFileSync(path.join(ROOT, 'public', 'tg-analytics.js'), 'utf8');
  assert.ok(analytics.includes("'/tiktok-demo'"), 'tg-analytics.js allowlists /tiktok-demo');
  assert.ok(analytics.includes("'/sneak'"), 'tg-analytics.js allowlists /sneak');
  const sneak = fs.readFileSync(path.join(ROOT, 'public', 'sneak.html'), 'utf8');
  assert.match(sneak, /Set up ThumbGate on your computer/);
});
