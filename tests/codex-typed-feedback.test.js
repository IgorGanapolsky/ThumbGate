'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-codex-typed-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cwd = path.join(home, 'demo');
  fs.mkdirSync(cwd);
  const dir = path.join(cwd, '.thumbgate');
  const cli = path.resolve(__dirname, '../bin/cli.js');
  const env = {
    HOME: home, USERPROFILE: home, PATH: path.dirname(process.execPath), NODE_ENV: 'test', CI: 'true',
    CODEX_THREAD_ID: 'codex-test-thread', THUMBGATE_HOST: 'codex',
    THUMBGATE_PROJECT_DIR: cwd, THUMBGATE_FEEDBACK_DIR: dir, THUMBGATE_CAPTURE_INLINE: '1',
    THUMBGATE_NO_NUDGE: '1', THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_DASHBOARD_NO_OPEN: '1',
    THUMBGATE_HOSTED_SYNC: '0', THUMBGATE_HOSTED_SYNC_UP: '0', THUMBGATE_TEAM_SYNC: '0',
    THUMBGATE_AUTO_CONSOLIDATE: '0',
  };
  function run(args, input = '') {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd, env, input, encoding: 'utf8', timeout: 15000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }
  function rows(name) {
    const file = path.join(dir, name + '-log.jsonl');
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  }
  return { cwd, dir, env, run, rows };
}

test('CLI capture returns a verifiable feedback ID without a memory for a bare thumbs up', (t) => {
  const { run, rows } = fixture(t);
  const receipt = JSON.parse(run(['capture', '--feedback=up', '--context=thumbs up', '--json']));
  assert.equal(receipt.ok, true);
  assert.ok(receipt.feedbackId);
  assert.equal(receipt.memoryId, null);
  assert.equal(receipt.promoted, false);
  assert.deepEqual(rows('feedback').map((row) => row.id), [receipt.feedbackId]);
  assert.deepEqual(rows('memory'), []);
});

// Exercise the CLI handler with synthetic Codex hook input. This does not simulate a native ChatGPT vote.
test('Codex typed feedback distinguishes a rating from a reusable memory and deduplicates retries', (t) => {
  const { cwd, dir, env, run, rows } = fixture(t);
  const timestamp = new Date().toISOString();
  function submit(promptId, prompt) {
    const output = run(['hook-auto-capture'], JSON.stringify({
      hook_event_name: 'UserPromptSubmit', cwd, session_id: env.CODEX_THREAD_ID,
      prompt_id: promptId, timestamp, prompt,
    }));
    assert.doesNotMatch(output, /stored as a lesson|\d+ lessons|avg confidence/i);
    return output;
  }

  const bare = submit('p1', 'thumbs up');
  assert.match(bare, /Thumbs up recorded/);
  assert.match(bare, /Reusable memory: not created/);
  assert.match(bare, /1 rating\b/);
  assert.doesNotMatch(bare, /Memory ID/);
  const ratings = rows('feedback');
  assert.equal(ratings.length, 1);
  assert.equal(ratings[0].actionType, 'no-action');
  assert.ok(bare.includes('Feedback ID: ' + ratings[0].id));
  const bareRetry = submit('p1', 'thumbs up');
  assert.match(bareRetry, /Feedback already captured/);
  assert.ok(bareRetry.includes(ratings[0].id));
  assert.deepEqual(rows('feedback'), ratings);
  assert.deepEqual(rows('memory'), []);

  const reason = 'run targeted tests before reporting the update as verified';
  const prompt = 'thumbs up: ' + reason;
  const specific = submit('p2', prompt);
  assert.match(specific, /Thumbs up recorded/);
  assert.match(specific, /2 ratings\b/);
  assert.doesNotMatch(specific, /Reusable memory: not created/);
  const feedback = rows('feedback');
  const memories = rows('memory');
  assert.equal(feedback.length, 2);
  assert.equal(memories.length, 1);
  for (const row of feedback) {
    assert.equal(row.signal, 'positive');
    assert.equal(row.reviewOrigin, 'human');
    assert.equal(row.sessionId, env.CODEX_THREAD_ID);
    assert.equal(row.sourceEvent.source, 'codex-user-prompt');
  }
  assert.equal(feedback[1].actionType, 'store-learning');
  assert.equal(memories[0].sourceFeedbackId, feedback[1].id);
  assert.equal(memories[0].projectKey, feedback[1].projectKey);
  assert.ok(memories[0].content.includes(reason));
  const retry = submit('p2', prompt);
  assert.match(retry, /Feedback already captured/);
  for (const receipt of [specific, retry]) {
    assert.ok(receipt.includes('Feedback ID: ' + feedback[1].id));
    assert.match(receipt, /Memory ID\s*:/);
    assert.ok(receipt.includes(memories[0].id));
  }
  assert.deepEqual(rows('feedback'), feedback);
  assert.deepEqual(rows('memory'), memories);
  const cache = JSON.parse(fs.readFileSync(path.join(dir, 'statusline_cache.json'), 'utf8'));
  assert.equal(Number(cache.thumbs_up), 2);
});
