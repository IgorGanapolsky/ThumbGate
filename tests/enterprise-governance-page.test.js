'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const PAGE_PATH = path.resolve(__dirname, '../public/enterprise-governance.html');

test('enterprise-governance: HTML file exists and is valid', () => {
  assert.ok(fs.existsSync(PAGE_PATH), 'public/enterprise-governance.html must exist');
  const html = fs.readFileSync(PAGE_PATH, 'utf8');
  assert.ok(html.length > 1000);
  assert.doesNotMatch(html, /__GOOGLE_SITE_VERIFICATION_META__|__GA_BOOTSTRAP__/);
});

test('enterprise-governance: accurately bounds the approved local-workflow offer', () => {
 const html = fs.readFileSync(PAGE_PATH, 'utf8');
 assert.match(html, /supported hook integrations/);
 assert.match(html, /No enterprise rollout, SSO, hosted team sync or org-wide audit dashboard/);
 assert.match(html, /Matching destructive actions warn by default/);
 assert.doesNotMatch(html, /100%|Runaway Loop Exposure|PII Egress|NIST SP 800-53|fleet|Google Cloud Partner Ready/);
 const schemas = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
 assert.equal(schemas.length, 1);
 const schema = JSON.parse(schemas[0][1]);
 // The $499 Setup Sprint is retired; the page offers the request-only team pilot.
 assert.equal(schema.offers.price, undefined);
 assert.equal(schema.offers.name, '14-day team pilot');
 assert.match(html, /href="\/pilot"/);
 assert.match(html, /href="\/ciso-benchmark"/);
 assert.match(html, /href="\/refer"/);
 assert.match(html, /OpenID AuthZEN 1\.0/);
 assert.match(html, /THUMBGATE_OFFLINE=1/);
 assert.doesNotMatch(html, /\$499|Setup Sprint|two business days/);
});

test('ciso-benchmark and refer pages exist, are packaged, and keep honest boundaries', () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../package.json'), 'utf8'));
  const cisoPath = path.resolve(__dirname, '../public/ciso-benchmark.html');
  const referPath = path.resolve(__dirname, '../public/refer.html');
  assert.ok(fs.existsSync(cisoPath), 'public/ciso-benchmark.html must exist');
  assert.ok(fs.existsSync(referPath), 'public/refer.html must exist');
  assert.ok(pkg.files.includes('public/ciso-benchmark.html'));
  assert.ok(pkg.files.includes('public/refer.html'));

  const cisoHtml = fs.readFileSync(cisoPath, 'utf8');
  assert.match(cisoHtml, /Three things security and IAM teams check in 2027/);
  assert.match(cisoHtml, /Interactive 4-stage maturity self-assessment/);
  assert.match(cisoHtml, /Policy effect matrix/);
  assert.match(cisoHtml, /Copy as Markdown/);
  assert.match(cisoHtml, /not generally available/i);
  assert.match(cisoHtml, /action="\/v1\/intake\/pilot-request"/);
  assert.doesNotMatch(cisoHtml, /\$99\s*\/?\s*seat|\$499|Setup Sprint/i);

  const referHtml = fs.readFileSync(referPath, 'utf8');
  assert.match(referHtml, /B2B Referral Program/);
  assert.match(referHtml, /15% of Year-1 collected revenue/);
  assert.match(referHtml, /donation in your name/i);
  assert.match(referHtml, /action="\/v1\/intake\/pilot-request"/);
  assert.doesNotMatch(referHtml, /\$99\s*\/?\s*seat|\$499|Setup Sprint/i);
});

test('live API server renders /enterprise, /ciso-benchmark, /maturity, and /refer with resolved origin', async () => {
  const os = require('node:os');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cerbos-pages-'));
  const prevDir = process.env.THUMBGATE_FEEDBACK_DIR;
  const prevKey = process.env.THUMBGATE_API_KEY;
  const prevRate = process.env.THUMBGATE_NO_RATE_LIMIT;
  process.env.THUMBGATE_FEEDBACK_DIR = tmpDir;
  process.env.THUMBGATE_API_KEY = 'test-key-cerbos-pages';
  process.env.THUMBGATE_NO_RATE_LIMIT = '1';
  const { server, port } = await require('../src/api/server').startServer({ host: '127.0.0.1', port: 0 });
  const origin = `http://127.0.0.1:${port}`;
  try {
    for (const [route, expected] of [
      ['/enterprise', /Three checks regulated security teams ask/],
      ['/ciso-benchmark', /The CISO’s benchmark for AI coding-agent action control/],
      ['/maturity', /Interactive 4-stage maturity self-assessment/],
      ['/refer', /B2B Referral Program/],
    ]) {
      const res = await fetch(`${origin}${route}`);
      assert.equal(res.status, 200, `${route} should return 200`);
      const body = await res.text();
      assert.match(body, expected, `${route} missing expected content`);
      assert.doesNotMatch(body, /__APP_ORIGIN__/, `${route} must resolve __APP_ORIGIN__`);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (prevDir === undefined) delete process.env.THUMBGATE_FEEDBACK_DIR; else process.env.THUMBGATE_FEEDBACK_DIR = prevDir;
    if (prevKey === undefined) delete process.env.THUMBGATE_API_KEY; else process.env.THUMBGATE_API_KEY = prevKey;
    if (prevRate === undefined) delete process.env.THUMBGATE_NO_RATE_LIMIT; else process.env.THUMBGATE_NO_RATE_LIMIT = prevRate;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
