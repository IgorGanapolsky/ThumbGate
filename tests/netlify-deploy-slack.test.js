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

test('formatDeploy writes one compact line for previews, production and failures', async () => {
  const { formatDeploy } = await import(modUrl);
  const preview = formatDeploy({
    state: 'ready',
    context: 'deploy-preview',
    review_id: 42,
    title: 'fix(site): hero\nmore',
    links: { permalink: 'https://abc--thumbgate.netlify.app' },
    review_url: 'https://github.com/x/y/pull/42',
  });
  assert.equal(
    preview,
    ':white_check_mark: PR #42 preview ready · fix(site): hero · <https://abc--thumbgate.netlify.app|open> <https://github.com/x/y/pull/42|PR>',
  );
  const failed = formatDeploy({
    state: 'error',
    context: 'production',
    id: 'd1',
    admin_url: 'https://app.netlify.com/projects/thumbgate',
    error_message: 'Build script returned non-zero exit code: 2',
  });
  assert.equal(
    failed,
    ':x: production deploy failed · Build script returned non-zero exit code: 2 · <https://app.netlify.com/projects/thumbgate/deploys/d1|log>',
  );
  assert.equal(formatDeploy({ state: 'building', context: 'production' }), null);
  assert.equal(formatDeploy(null), null);
  assert.ok(!formatDeploy({ state: 'ready', context: 'production', title: '<!channel> hi' }).includes('<!channel>'));
});
