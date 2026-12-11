'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const modUrl = pathToFileURL(path.join(__dirname, '..', 'deploy', 'netlify', 'functions', 'entire-to-slack.mjs')).href;

test('formatEntire posts a plain verdict card with links and converts markdown', async () => {
  const { formatEntire } = await import(modUrl);
  const card = formatEntire({
    name: 'Entire Gates', conclusion: 'success', pr: 42, url: 'https://github.com/IgorGanapolsky/ThumbGate/runs/1',
    summary: '- ✅ **Findings**: passed\n\n[Trail #1 on Entire](https://entire.com/gh/x)',
  });
  assert.match(card.text, /Entire Gates success on PR #42/);
  const flat = JSON.stringify(card.blocks);
  assert.match(flat, /pull\/42/);
  assert.match(flat, /<https:\/\/entire\.com\/gh\/x\|Trail #1 on Entire>/);
  assert.doesNotMatch(flat, /\*\*/);
});

test('formatEntire stays quiet for pending or skipped checks', async () => {
  const { formatEntire } = await import(modUrl);
  assert.equal(formatEntire({ name: 'Entire Gates', conclusion: '' }), null);
  assert.equal(formatEntire({ name: 'Entire Gates', conclusion: 'skipped' }), null);
  assert.equal(formatEntire({ name: 'Entire Gates', conclusion: 'neutral' }), null);
});

test('formatEntire skips a failure that only says CI has not passed, keeps a findings failure', async () => {
  const { formatEntire } = await import(modUrl);
  const ci = '- ❌ **Checks**: failed — CI checks have not passed\n- ✅ **Findings**: passed — No blocking findings';
  assert.equal(formatEntire({ name: 'Entire Gates', conclusion: 'failure', pr: 1, summary: ci }), null);
  const bad = '- ❌ **Findings**: failed — 2 blocking findings\n- ❌ **Checks**: failed — CI checks have not passed';
  assert.ok(formatEntire({ name: 'Entire Gates', conclusion: 'failure', pr: 1, summary: bad }));
});

test('handler rejects a request without a valid OIDC token', async () => {
  const { default: handler } = await import(modUrl);
  const res = await handler(new Request('https://x/hooks/entire', { method: 'POST', body: '{}', headers: { authorization: 'Bearer nope' } }));
  assert.equal(res.status, 401);
  assert.equal((await handler(new Request('https://x/hooks/entire'))).status, 405);
});
