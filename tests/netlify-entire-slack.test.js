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

test('formatEntire distinguishes a Trail from its change without rewriting the target', async () => {
  const { formatEntire } = await import(modUrl);
  const url = 'https://entire.com/gh/team-name/-/trails/123/changes/ThumbGate/45';
  for (const label of ['Trail #45 on Entire', 'Trail #123 on Entire']) {
    const card = formatEntire({ pr: 42, conclusion: 'failure', summary: '[' + label + '](' + url + ')' });
    assert.equal(card.blocks[1].text.text, '<' + url + '|Trail #123 · Change #45 on Entire>');
  }
});

test('formatEntire needs both a Trail label and an Entire change URL to rename a link', async () => {
  const { formatEntire } = await import(modUrl);
  const change = 'https://entire.com/gh/team-name/-/trails/123/changes/ThumbGate/45';
  const trail = 'https://entire.com/gh/team-name/-/trails/123';
  for (const [label, url] of [
    ['Review the change', change],
    ['Trail #123 on Entire', trail],
  ]) {
    const card = formatEntire({ conclusion: 'success', summary: `[${label}](${url})` });
    assert.equal(card.blocks[1].text.text, `<${url}|${label}>`);
  }
});

test('formatEntire leaves other links and plain Trail text alone', async () => {
  const { formatEntire } = await import(modUrl);
  const url = 'https://example.com/gh/team/-/trails/10/changes/ThumbGate/22';
  const card = formatEntire({ conclusion: 'success', summary: 'See [Trail #22 on Entire](' + url + ') and Trail #22.' });
  assert.equal(card.blocks[1].text.text, 'See <' + url + '|Trail #22 on Entire> and Trail #22.');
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

test('first-verdict dedupe posts the earliest run per commit and verdict only', () => {
  const { shouldPost } = require('../scripts/entire-slack-first-verdict.js');
  const runs = [
    { id: 10, name: 'Entire Gates', status: 'completed', conclusion: 'success' },
    { id: 11, name: 'Entire Gates', status: 'completed', conclusion: 'success' },
    { id: 12, name: 'Entire Gates', status: 'completed', conclusion: 'neutral' },
    { id: 9, name: 'Other', status: 'completed', conclusion: 'success' },
  ];
  assert.equal(shouldPost({ checkRuns: runs, id: 10, name: 'Entire Gates', conclusion: 'success' }), true);
  assert.equal(shouldPost({ checkRuns: runs, id: 11, name: 'Entire Gates', conclusion: 'success' }), false);
  // a changed verdict on the same commit is news
  assert.equal(shouldPost({ checkRuns: runs, id: 13, name: 'Entire Gates', conclusion: 'failure' }), true);
  // an unfinished earlier run does not suppress
  const pending = [{ id: 1, name: 'Entire Gates', status: 'in_progress', conclusion: null }];
  assert.equal(shouldPost({ checkRuns: pending, id: 2, name: 'Entire Gates', conclusion: 'success' }), true);
  // unreadable input fails open
  assert.equal(shouldPost({ checkRuns: null, id: 'x', name: 'Entire Gates', conclusion: 'success' }), true);
});

test('entire-to-slack workflow dedupes before posting and stays free', () => {
  const fs = require('node:fs');
  const yml = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'entire-to-slack.yml'), 'utf8');
  assert.match(yml, /entire-slack-first-verdict\.js/);
  assert.match(yml, /checks: read/);
  assert.match(yml, /steps\.dedupe\.outputs\.verdict != 'skip'/);
  assert.match(yml, /timeout-minutes: 5/);
  for (const line of yml.split('\n').filter((l) => /uses:/.test(l))) assert.match(line, /@[0-9a-f]{40}/, 'actions must be pinned by SHA');
});

test('a dead Slack token is reported with a fixed code the workflow warns on, never Slack raw text', () => {
  const fs = require('node:fs');
  const fn = fs.readFileSync(path.join(__dirname, '..', 'deploy/netlify/functions/entire-to-slack.mjs'), 'utf8');
  const yml = fs.readFileSync(path.join(__dirname, '..', '.github/workflows/entire-to-slack.yml'), 'utf8');
  assert.match(fn, /new Response\('slack_token_dead'/);
  assert.match(yml, /\*slack_token_dead\*/);
  assert.doesNotMatch(fn, /new Response\([^)]*err\.message/);
});

test('the relay skips neutral events and retries only its read before posting', () => {
  const fs = require('node:fs');
  const workflow = fs.readFileSync(path.join(__dirname, '..', '.github/workflows/entire-to-slack.yml'), 'utf8');
  const [beforePost, post] = workflow.split('code=$(curl');
  assert.match(beforePost, /github\.event\.check_run\.conclusion != 'neutral'/);
  assert.match(beforePost, /github\.event\.check_run\.conclusion != 'skipped'/);
  assert.match(beforePost, /--connect-timeout 5 --max-time 10/);
  assert.match(beforePost, /OIDC request failed/);
  assert.match(post, /-X POST/);
  assert.doesNotMatch(post, /--retry/);
});

test('a partial OIDC read is discarded before retry and a failed read cannot post', t => {
  const { spawnSync } = require('node:child_process');
  const fs = require('node:fs');
  const yml = fs.readFileSync(path.join(__dirname, '..', '.github/workflows/entire-to-slack.yml'), 'utf8');
  const start = yml.indexOf('          set -o pipefail');
  const end = yml.indexOf('          body=$(node', start);
  assert.ok(start > 0 && end > start);
  const read = yml.slice(start, end);
  // Use a synthetic transport and a clean environment. No network or workflow secrets.
  const script = `set -e
    sleep() { :; }
    curl() {
      echo attempt >&2
      read -r outcome
      if [[ "$outcome" == recovery ]]; then
        printf '{"value":"ok"}200'
      elif [[ "$outcome" == malformed ]]; then
        printf 'invalid response200'
      elif [[ "$outcome" == unavailable ]]; then
        printf 'temporarily unavailable503'
      elif [[ "$outcome" == denied ]]; then
        printf 'denied403'
      else
        printf '{"value":"partial'
        return 28
      fi
    }
    ${read}
    test "$token" = ok`;
  const cases = [
    ['timeout recovery', 0, 2], ['timeout timeout timeout', 1, 3],
    ['unavailable recovery', 0, 2], ['denied', 1, 1], ['malformed', 1, 1],
  ];
  for (const [scenario, status, attempts] of cases) {
    const result = spawnSync('bash', ['--noprofile', '--norc', '-c', script], {
      encoding: 'utf8', input: scenario.split(' ').join('\n') + '\n', env: { PATH: process.env.PATH }, timeout: 5000,
    });
    if (result.error?.code === 'ENOENT' && process.platform === 'win32') return t.skip('Requires bash');
    assert.equal(result.status, status, scenario);
    assert.equal(result.stderr, 'attempt\n'.repeat(attempts));
    assert.equal(result.stdout, status ? '::error::OIDC request failed before the Entire hook. No POST attempted.\n' : '');
  }
});
