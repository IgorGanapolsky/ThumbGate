'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { startServer } = require('../src/api/server');

const calcHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'calculator.html'), 'utf8');

test('calculator.html provides all four inputs, live exposure math, shareable URL, 14-day trial CTA, and primary research links', () => {
  for (const id of ['team', 'hours', 'rate', 'incidents', 'annualCost', 'shareUrl', 'copyShare', 'trialCta']) {
    assert.ok(calcHtml.includes(`id="${id}"`), `calculator.html must include #${id}`);
  }
  assert.match(calcHtml, /no signup/i);
  assert.match(calcHtml, /Start 14-day free trial/);
  assert.match(calcHtml, /https:\/\/www\.gartner\.com\/en\/newsroom\/press-releases\/2025-06-25-gartner-predicts-over-40-percent-of-agentic-ai-projects-will-be-canceled-by-end-of-2027/);
  assert.match(calcHtml, /https:\/\/www\.ory\.com\/blog\/ory-research-ai-agents-delayed-over-security-compliance-concerns/);
  assert.doesNotMatch(calcHtml, /\bCursor\b/);
});

test('GET /calculator serves HTML 200 without unresolved template tokens', async (t) => {
  const prevApiKey = process.env.THUMBGATE_API_KEY;
  const prevDir = process.env.THUMBGATE_FEEDBACK_DIR;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-calc-test-'));
  process.env.THUMBGATE_API_KEY = 'test-calculator-key';
  process.env.THUMBGATE_FEEDBACK_DIR = tmpDir;

  const { server } = await startServer({ port: 0, host: '127.0.0.1' });
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    if (prevApiKey === undefined) delete process.env.THUMBGATE_API_KEY;
    else process.env.THUMBGATE_API_KEY = prevApiKey;
    if (prevDir === undefined) delete process.env.THUMBGATE_FEEDBACK_DIR;
    else process.env.THUMBGATE_FEEDBACK_DIR = prevDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const { port } = server.address();
  const res = await new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${port}/calculator`, (incoming) => {
      let body = '';
      incoming.on('data', (chunk) => { body += chunk; });
      incoming.on('end', () => resolve({ status: incoming.statusCode, body }));
    }).on('error', reject);
  });

  assert.equal(res.status, 200);
  assert.match(res.body, /What does one AI assistant mistake cost your team\?/);
  assert.doesNotMatch(res.body, /__APP_ORIGIN__|__PACKAGE_VERSION__|__PRO_PRICE_DOLLARS__|__GA_BOOTSTRAP__/);
});
