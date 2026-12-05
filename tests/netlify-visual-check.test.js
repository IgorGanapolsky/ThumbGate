'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { generateKeyPairSync, createSign } = require('node:crypto');
const { pathToFileURL } = require('node:url');

const { pickPages, summarize } = require('../scripts/netlify-visual-check.js');

const modUrl = pathToFileURL(path.join(__dirname, '..', 'deploy', 'netlify', 'functions', 'visual-check.mjs')).href;

test('pickPages keeps changed public HTML pages and falls back to home and pricing', () => {
  assert.deepEqual(pickPages(['public/pricing.html', 'public/js/app.js', 'public/guides/a.html', 'src/x.html']), ['pricing.html', 'guides/a.html']);
  assert.deepEqual(pickPages(['public/style.css']), ['index.html', 'pricing.html']);
  assert.deepEqual(pickPages(['public/../secret.html']), ['index.html', 'pricing.html']);
  assert.equal(pickPages(Array.from({ length: 10 }, (_, i) => `public/p${i}.html`)).length, 6);
});

test('summarize keeps the larger desktop or mobile change per page', () => {
  const rows = summarize([
    { page: 'pricing.html', viewport: 'desktop', status: 'changed', changedPct: 0.4 },
    { page: 'pricing.html', viewport: 'mobile', status: 'changed', changedPct: 2.1 },
    { page: 'index.html', viewport: 'desktop', status: 'same', changedPct: 0 },
    { page: 'index.html', viewport: 'mobile', status: 'same', changedPct: 0 },
  ]);
  assert.deepEqual(rows, [
    { page: 'pricing.html', status: 'changed', changedPct: 2.1 },
    { page: 'index.html', status: 'same', changedPct: 0 },
  ]);
});

test('formatVisual writes one safe line', async () => {
  const { formatVisual } = await import(modUrl);
  assert.equal(
    formatVisual({
      pr: 42,
      sha: 'abcdef1234567',
      artifactUrl: 'https://github.com/IgorGanapolsky/ThumbGate/actions/runs/1/artifacts/2',
      pages: [
        { page: 'pricing.html', status: 'changed', changedPct: 2.1 },
        { page: 'index.html', status: 'same', changedPct: 0 },
      ],
    }),
    ':frame_with_picture: PR #42 visual check (abcdef1) · pricing.html 2.1% changed, index.html no visual change · <https://github.com/IgorGanapolsky/ThumbGate/actions/runs/1/artifacts/2|screenshots> <https://deploy-preview-42--thumbgate.netlify.app|preview>',
  );
  const quiet = formatVisual({ pr: 7, pages: [{ page: 'index.html', status: 'same' }], artifactUrl: 'https://evil.example/x' });
  assert.equal(quiet, ':white_circle: PR #7 visual check · index.html no visual change <https://deploy-preview-7--thumbgate.netlify.app|preview>');
  assert.ok(!formatVisual({ pr: 7, pages: [{ page: '<!channel>', status: 'new' }] }).includes('<!channel>'));
  assert.equal(formatVisual({ pr: 'x', pages: [] }), null);
  assert.equal(formatVisual({ pr: 3, pages: [] }), null);
});

test('verifyOidc accepts only this repo visual-check workflow tokens', async () => {
  const { verifyOidc, AUDIENCE, REPO } = await import(modUrl);
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwks = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256' }] };
  const now = 1_800_000_000;
  const sign = (claims, kid = 'k1') => {
    const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const head = `${enc({ alg: 'RS256', kid })}.${enc(claims)}`;
    const sig = createSign('RSA-SHA256').update(head).sign(privateKey).toString('base64url');
    return `${head}.${sig}`;
  };
  const good = {
    iss: 'https://token.actions.githubusercontent.com',
    aud: AUDIENCE,
    repository: REPO,
    job_workflow_ref: `${REPO}/.github/workflows/netlify-visual-check.yml@refs/pull/1/merge`,
    exp: now + 300,
  };
  assert.ok(verifyOidc(sign(good), jwks, now));
  assert.equal(verifyOidc(sign({ ...good, repository: 'someone/fork' }), jwks, now), null);
  assert.equal(verifyOidc(sign({ ...good, aud: 'other' }), jwks, now), null);
  assert.equal(verifyOidc(sign({ ...good, job_workflow_ref: `${REPO}/.github/workflows/other.yml@refs/heads/main` }), jwks, now), null);
  assert.equal(verifyOidc(sign({ ...good, exp: now - 1 }), jwks, now), null);
  assert.equal(verifyOidc(sign(good, 'unknown'), jwks, now), null);
  const tampered = sign(good).split('.');
  tampered[1] = Buffer.from(JSON.stringify({ ...good, repository: 'x/y' })).toString('base64url');
  assert.equal(verifyOidc(tampered.join('.'), jwks, now), null);
  assert.equal(verifyOidc('', jwks, now), null);
});
