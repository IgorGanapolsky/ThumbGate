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
 assert.match(html, /Catastrophic defaults \(force pushes, root\/home wipes, credential exfiltration, and self-tampering\) deny before execution/);
 assert.match(html, /other matching destructive actions warn by default/);
 assert.match(html, /THUMBGATE_STRICT_ENFORCEMENT=1/);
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
  assert.match(cisoHtml, /THUMBGATE_STRICT_ENFORCEMENT=1/);
  assert.match(cisoHtml, /plan30\.textContent = stage\.plan30/);
  assert.match(cisoHtml, /\.score-num[\s\S]*color:\s*#111\s*!important/);
  assert.match(cisoHtml, /<option>101\+<\/option>/);
  assert.doesNotMatch(cisoHtml, /<option>100\+<\/option>/);
  assert.doesNotMatch(cisoHtml, /\$99\s*\/?\s*seat|\$499|Setup Sprint/i);

  const referHtml = fs.readFileSync(referPath, 'utf8');
  assert.match(referHtml, /B2B Referral Program/);
  assert.match(referHtml, /15% of Year-1 collected revenue/);
  assert.match(referHtml, /donation in your name/i);
  assert.match(referHtml, /action="\/v1\/intake\/pilot-request"/);
  assert.match(referHtml, /<option>101\+<\/option>/);
  assert.doesNotMatch(referHtml, /<option>100\+<\/option>/);
  assert.match(referHtml, /form\.reset\(\);\s*btn\.disabled = false;/);
  const referSchemas = [...referHtml.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
  assert.equal(referSchemas.length, 1);
  assert.equal(JSON.parse(referSchemas[0][1])['@type'], 'WebPage');
  assert.doesNotMatch(referHtml, /\$99\s*\/?\s*seat|\$499|Setup Sprint/i);
});

test('pilot intake accepts Kiro and 101+, distinguishes referral owner emails, and offline mode disables update & Sentry', async () => {
  const pilot = require('../scripts/pilot-request');
  const validated = pilot.validatePilotRequest({ name: 'Jane Doe — Acme', email: 'jane@acme.test', teamSize: '101+', agent: 'Kiro', source: 'referral', page: '/refer' });
  assert.equal(validated.ok, true);
  const sent = [];
  const res = await pilot.notifyOwner(validated.request, { ownerEmails: ['owner@example.test'], sendEmail: async (m) => { sent.push(m); return { sent: true }; } });
  assert.equal(res.sent, true);
  assert.match(sent[0].subject, /^ThumbGate referral introduction:/);
  assert.match(sent[0].text, /Source: referral/);
  assert.match(sent[0].text, /Page: \/refer/);
  const pilotOnly = pilot.validatePilotRequest({ name: 'Pilot Lead', email: 'lead@acme.test', teamSize: '6-20', agent: 'Claude Code', source: 'ciso_benchmark', page: '/ciso-benchmark' }).request;
  const summary = pilot.summarizePilotRequests([validated.request, pilotOnly], 30);
  assert.equal(summary.count, 1);
  assert.equal(summary.referralCount, 1);

  const https = require('node:https');
  const { checkUpdate } = require('../scripts/check-update');
  const { __test__: { injectSentryBrowserTag, createSentryClient, injectPosthog } } = require('../src/api/server');
  const prevOffline = process.env.THUMBGATE_OFFLINE;
  const origHttpsGet = https.get;
  let outboundCalls = 0;
  https.get = () => { outboundCalls += 1; throw new Error('outbound https forbidden in offline mode'); };
  process.env.THUMBGATE_OFFLINE = '1';
  try {
    const upd = await checkUpdate({ verbose: false, force: true });
    assert.equal(upd.updateAvailable, false);
    assert.equal(upd.offline, true);
    assert.equal(upd.error, undefined);
    assert.equal(outboundCalls, 0);
    const dsn = 'https://0123456789abcdef0123456789abcdef@o1.ingest.sentry.io/1';
    const html = '<html><head></head><body><script src="/tg-analytics.js"></script></body></html>';
    const onlineEnv = { SENTRY_DSN: dsn, POSTHOG_API_KEY: 'phc_0123456789abcdef0123456789', THUMBGATE_POSTHOG_ENABLED: '1' };
    const offlineEnv = { ...onlineEnv, THUMBGATE_OFFLINE: '1' };
    assert.equal(createSentryClient({ env: onlineEnv }).status().configured, true);
    assert.match(injectSentryBrowserTag(html, '/pricing', {}, onlineEnv), /data-tg-sentry/);
    assert.match(injectPosthog(html, '/pricing', {}, onlineEnv), /data-tg-posthog/);
    assert.equal(createSentryClient({ env: offlineEnv }).status().configured, false);
    assert.equal(injectSentryBrowserTag(html, '/pricing', {}, offlineEnv), html);
    assert.doesNotMatch(injectPosthog(html, '/pricing', {}, offlineEnv), /data-tg-posthog/);
  } finally {
    https.get = origHttpsGet;
    if (prevOffline === undefined) delete process.env.THUMBGATE_OFFLINE; else process.env.THUMBGATE_OFFLINE = prevOffline;
  }
});

test('live API server renders /enterprise, /ciso-benchmark, /maturity, and /refer with resolved origin', async () => {
  const os = require('node:os');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cerbos-pages-'));
  const prevDir = process.env.THUMBGATE_FEEDBACK_DIR;
  const prevKey = process.env.THUMBGATE_API_KEY;
  const prevRate = process.env.THUMBGATE_NO_RATE_LIMIT;
  let server;
  try {
    process.env.THUMBGATE_FEEDBACK_DIR = tmpDir;
    process.env.THUMBGATE_API_KEY = 'test-key-cerbos-pages';
    process.env.THUMBGATE_NO_RATE_LIMIT = '1';
    const started = await require('../src/api/server').startServer({ host: '127.0.0.1', port: 0 });
    server = started.server;
    const origin = `http://127.0.0.1:${started.port}`;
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
      assert.ok(body.includes(origin), `${route} must embed resolved origin ${origin}`);
    }
    const intake = await fetch(`${origin}/v1/intake/pilot-request`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Kiro Referrer', email: 'kiro@example.test', teamSize: '101+', agent: 'Kiro', source: 'referral', page: '/refer' }),
    });
    assert.equal(intake.status, 200);
    assert.equal((await intake.json()).ok, true);
    const prevOff = process.env.THUMBGATE_OFFLINE;
    const prevPh = process.env.POSTHOG_API_KEY;
    const prevPhOn = process.env.THUMBGATE_POSTHOG_ENABLED;
    process.env.THUMBGATE_OFFLINE = '1';
    process.env.POSTHOG_API_KEY = 'phc_0123456789abcdef0123456789';
    process.env.THUMBGATE_POSTHOG_ENABLED = '1';
    try {
      const ingest = await fetch(`${origin}/ingest/static/array.js`);
      assert.equal(ingest.status, 503);
      const offlineCiso = await (await fetch(`${origin}/ciso-benchmark`)).text();
      assert.doesNotMatch(offlineCiso, /plausible\.io|googletagmanager\.com|data-tg-posthog|data-tg-sentry/);
    } finally {
      if (prevOff === undefined) delete process.env.THUMBGATE_OFFLINE; else process.env.THUMBGATE_OFFLINE = prevOff;
      if (prevPh === undefined) delete process.env.POSTHOG_API_KEY; else process.env.POSTHOG_API_KEY = prevPh;
      if (prevPhOn === undefined) delete process.env.THUMBGATE_POSTHOG_ENABLED; else process.env.THUMBGATE_POSTHOG_ENABLED = prevPhOn;
    }
  } finally {
    if (server) {
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
    if (prevDir === undefined) delete process.env.THUMBGATE_FEEDBACK_DIR; else process.env.THUMBGATE_FEEDBACK_DIR = prevDir;
    if (prevKey === undefined) delete process.env.THUMBGATE_API_KEY; else process.env.THUMBGATE_API_KEY = prevKey;
    if (prevRate === undefined) delete process.env.THUMBGATE_NO_RATE_LIMIT; else process.env.THUMBGATE_NO_RATE_LIMIT = prevRate;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
