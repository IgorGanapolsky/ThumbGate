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

test('formatVisual posts one plain-English card only for visible site changes', async () => {
  const { formatVisual } = await import(modUrl);
  const card = formatVisual({
    pr: 42,
    title: 'fix(site): tighten hero copy (#42)',
    artifactUrl: 'https://github.com/IgorGanapolsky/ThumbGate/actions/runs/1/artifacts/2',
    pages: [
      { page: 'pricing.html', status: 'changed', changedPct: 2.1 },
      { page: 'index.html', status: 'same', changedPct: 0 },
    ],
  });
  assert.equal(card.text, 'Site change in PR #42: Fix (site): Tighten hero copy');
  const flat = JSON.stringify(card);
  assert.match(flat, /Site change · PR #42/);
  assert.match(flat, /pricing\.html \(2\.1% of the page\)/);
  assert.match(flat, /1 other checked page unchanged/);
  assert.match(flat, /deploy-preview-42--thumbgate\.netlify\.app\/pricing\.html\|Live preview/);
  assert.match(flat, /actions\/runs\/1\/artifacts\/2\|Before\/after screenshots/);
  assert.match(flat, /pull\/42\|Pull request #42/);
  // Noise: version-string diffs and unchanged pages post nothing.
  assert.equal(formatVisual({ pr: 7, pages: [{ page: 'install.html', status: 'changed', changedPct: 0.01 }, { page: 'index.html', status: 'same' }] }), null);
  assert.equal(formatVisual({ pr: 7, pages: [{ page: 'index.html', status: 'same' }] }), null);
  assert.ok(formatVisual({ pr: 7, pages: [{ page: 'guide.html', status: 'new' }] }));
  assert.ok(!JSON.stringify(formatVisual({ pr: 7, title: '<!channel> hi', pages: [{ page: '<!channel>', status: 'new' }] })).includes('<!channel>'));
  assert.ok(!JSON.stringify(formatVisual({ pr: 7, artifactUrl: 'https://evil.example/x', pages: [{ page: 'a.html', status: 'new' }] })).includes('evil.example'));
  assert.equal(formatVisual({ pr: 'x', pages: [] }), null);
  assert.equal(formatVisual({ pr: 3, pages: [] }), null);
});

test('formatDigest summarises live version, shipped PRs and the waiting queue', async () => {
  const { formatDigest } = await import(pathToFileURL(path.join(__dirname, '..', 'deploy', 'netlify', 'functions', 'daily-digest.mjs')).href);
  const d = formatDigest({
    date: 'Tue, Dec 8', liveVersion: '1.90.8', npmVersion: '1.90.8', openCount: 3,
    merged: [{ number: 5890, title: 'chore(release): 1.90.8' }],
    waiting: [{ number: 5891, title: 'feat: spend checkpoints', note: 'draft' }],
  });
  const flat = JSON.stringify(d);
  assert.equal(d.text, 'Daily digest: 1 shipped, 3 waiting. Live 1.90.8.');
  assert.match(flat, /v1\.90\.8\*, npm shows \*v1\.90\.8\*\./);
  assert.match(flat, /#5890.*Maintenance \(release\): 1\.90\.8/);
  assert.match(flat, /Stuck or waiting \(3 open\)/);
  assert.match(formatDigest({ merged: [], waiting: [], liveVersion: 'x' }).blocks[4].text.text, /Nothing waiting/);
  assert.equal(formatDigest({ merged: Array.from({ length: 30 }, (_, i) => ({ number: i + 1, title: 'fix: x' })), mergedCount: 42, liveVersion: '1.0.0' }).text, 'Daily digest: 42 shipped, 0 waiting. Live 1.0.0.');
  assert.equal(formatDigest(null), null);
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
