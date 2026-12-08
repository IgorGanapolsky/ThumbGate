'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash, createHmac } = require('node:crypto');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const modUrl = pathToFileURL(path.join(__dirname, '..', 'deploy', 'netlify', 'functions', 'deploy-to-slack.mjs')).href;

function sign(body, secret, claims = {}) {
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const header = enc({ alg: 'HS256', typ: 'JWT' });
  const payload = enc({ iss: 'netlify', sha256: createHash('sha256').update(body).digest('hex'), ...claims });
  const sig = createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${sig}`;
}

test('verifySignature accepts a Netlify JWS and rejects tampering', async () => {
  const { verifySignature } = await import(modUrl);
  const body = '{"state":"ready"}';
  const token = sign(body, 'k1');
  assert.equal(verifySignature(token, body, 'k1'), true);
  assert.equal(verifySignature(token, '{"state":"error"}', 'k1'), false);
  assert.equal(verifySignature(token, body, 'k2'), false);
  assert.equal(verifySignature(sign(body, 'k1', { iss: 'evil' }), body, 'k1'), false);
  assert.equal(verifySignature('', body, 'k1'), false);
  assert.equal(verifySignature(token, body, ''), false);
});

test('preview build fills marketing placeholders and drops analytics', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const { renderDir } = require('../deploy/netlify/render.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'netlify-render-'));
  fs.cpSync(path.join(__dirname, '..', 'public'), dir, { recursive: true });
  assert.ok(renderDir(dir) > 0);
  for (const page of ['index.html', 'pricing.html']) {
    const html = fs.readFileSync(path.join(dir, page), 'utf8');
    assert.doesNotMatch(html, /__(APP_ORIGIN|PRO_PRICE_DOLLARS|PRO_PRICE_LABEL|GA_BOOTSTRAP)__/, page);
    assert.doesNotMatch(html, /plausible\.io\/js/, page);
    assert.match(html, /https:\/\/thumbgate\.ai/, page);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('formatDeploy stays quiet for routine events and explains real failures', async () => {
  const { formatDeploy } = await import(modUrl);
  // Routine: previews ready, production deployed, skipped builds, in-progress states.
  assert.equal(formatDeploy({ state: 'ready', context: 'deploy-preview', review_id: 42, title: 'fix: hero' }), null);
  assert.equal(formatDeploy({ state: 'ready', context: 'production', title: 'feat: x' }), null);
  assert.equal(
    formatDeploy({ state: 'error', context: 'production', error_message: "Canceled build due to no content change" }),
    null,
  );
  assert.equal(formatDeploy({ state: 'building', context: 'production' }), null);
  assert.equal(formatDeploy(null), null);
  const failed = formatDeploy({
    state: 'error',
    context: 'production',
    id: 'd1',
    title: 'fix(site): hero\nmore',
    admin_url: 'https://app.netlify.com/projects/thumbgate',
    error_message: 'Build script returned non-zero exit code: 2',
  });
  assert.match(failed, /Netlify build failed: Production/);
  assert.match(failed, /Change: fix\(site\): hero\n/);
  assert.match(failed, /Why: Build script returned non-zero exit code: 2/);
  assert.match(failed, /thumbgate\.ai \(Railway\) is not affected/);
  assert.match(failed, /<https:\/\/app\.netlify\.com\/projects\/thumbgate\/deploys\/d1\|Open the build log>/);
  const preview = formatDeploy({ state: 'error', context: 'deploy-preview', review_id: 7, review_url: 'https://github.com/x/y/pull/7', error_message: 'boom' });
  assert.match(preview, /PR #7/);
  assert.match(preview, /preview is unavailable/);
  assert.ok(!formatDeploy({ state: 'error', context: 'production', title: '<!channel> hi' }).includes('<!channel>'));
});
