'use strict';

// Fresh-model Goldfish (scripts/lesson-goldfish-model.js): opt-in, dry run unless --send, redacted, batched, report only.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { prepareLessons, parseRatings, runFreshModel, formatFreshModel, buildUserMessage } = require('../scripts/lesson-goldfish-model');

const ROWS = [
  { id: 'a', signal: 'negative', whatWentWrong: 'Pushed to main with failing tests.', whatToChange: 'Run npm test before git push.' },
  { id: 'b', signal: 'negative', content: 'thumbs down was for your last message' },
  { id: 'b', signal: 'negative', content: 'thumbs down was for your last message' }, // duplicate id
  { id: 'c', signal: 'positive', content: 'Used key sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA to call the API, worked' },
  { id: 'gone', signal: 'positive', content: 'nice', pruned: true },
];

function fakeFetch(calls, reply) {
  return async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body, headers: init.headers });
    const ids = [...body.messages[1].content.matchAll(/^(L\d+) \|/gm)].map((m) => m[1]);
    const content = JSON.stringify({ ratings: ids.map((id) => reply(id, body.messages[1].content)) });
    return { ok: true, headers: { get: () => 'application/json' }, json: async () => ({ choices: [{ message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }) };
  };
}

test('prepareLessons skips pruned and duplicate ids and redacts secrets', () => {
  const lessons = prepareLessons(ROWS);
  assert.deepEqual(lessons.map((l) => l.id), ['a', 'b', 'c']);
  const all = lessons.map((l) => l.text).join('\n');
  assert.equal(all.includes('sk-ant-api03-AAAA'), false);
  assert.equal(lessons.find((l) => l.id === 'b').textFlagged, true);
  assert.match(buildUserMessage(lessons, 0), /^L1 \| thumbs-down \| /m);
});

test('dry run by default: nothing is sent', async () => {
  const calls = [];
  const res = await runFreshModel({ rows: ROWS, env: { SUBQ_API_KEY: 'k' }, fetchImpl: fakeFetch(calls, () => ({})) });
  assert.equal(res.sent, false);
  assert.equal(calls.length, 0);
  assert.match(formatFreshModel(res), /Dry run: nothing was sent.*3 lessons \(1 request\)/);
});

test('--send batches lessons, maps ids back and compares with the text check', async () => {
  const calls = [];
  const fetchImpl = fakeFetch(calls, (id, msg) => {
    const line = msg.split('\n').find((l) => l.startsWith(`${id} |`));
    // The model calls the chat-pointing lesson and the praise not actionable.
    return { id, actionable: !/last message|worked/.test(line), reason: 'test' };
  });
  const res = await runFreshModel({ rows: ROWS, send: true, env: { SUBQ_API_KEY: 'k' }, args: { 'batch-size': 2 }, fetchImpl });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'https://api.subq.ai/v1/chat/completions');
  assert.equal(calls[0].headers.Authorization, 'Bearer k');
  assert.equal(JSON.stringify(calls.map((c) => c.body)).includes('sk-ant-api03-AAAA'), false);
  assert.equal(res.rated, 3);
  assert.equal(res.actionable, 1);
  assert.deepEqual(res.flagged.map((f) => f.id).sort(), ['b', 'c']);
  assert.equal(res.modelOnly, 1); // 'c' passed the text check but the model could not act on it
  assert.equal(res.usage.prompt_tokens, 20);
  assert.match(formatFreshModel(res), /3 rated; 1 actionable \(33%\), 2 not\..*Report only/s);
});

test('parseRatings drops ids that were not sent and non-boolean answers', () => {
  const { ratings } = parseRatings('{"ratings":[{"id":"L1","actionable":false,"reason":"x"},{"id":"L9","actionable":true},{"id":"L2","actionable":"yes"}]}', new Set(['L1', 'L2']));
  assert.deepEqual(ratings.map((r) => r.id), ['L1']);
  assert.equal(parseRatings('not json', new Set()).parseError, true);
});

test('--send without a provider fails clearly', async () => {
  await assert.rejects(runFreshModel({ rows: ROWS, send: true, env: {}, fetchImpl: async () => { throw new Error('no'); } }), /No provider/);
});

test('thumbgate lesson-goldfish --fresh-model is a dry run by default and edits nothing', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-goldfish-model-'));
  const feedbackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-goldfish-model-fb-'));
  const file = path.join(feedbackDir, 'memory-log.jsonl');
  const before = `${JSON.stringify({ id: 'x1', signal: 'negative', content: 'thumbs down was for your last message', projectKey: 'other' })}\n`;
  fs.writeFileSync(file, before);
  const env = { ...process.env, HOME: cwd, THUMBGATE_FEEDBACK_DIR: feedbackDir, THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_TELEMETRY: '0', SUBQ_API_KEY: '' };
  for (const n of ['PWD', 'INIT_CWD', 'CLAUDE_PROJECT_DIR', 'THUMBGATE_PROJECT_DIR', 'THUMBGATE_SUBQ_API_KEY', 'THUMBGATE_AUDIT_BASE_URL']) delete env[n];
  const cli = path.join(__dirname, '..', 'bin', 'cli.js');
  const res = spawnSync(process.execPath, [cli, 'lesson-goldfish', '--fresh-model', '--all-projects'], { cwd, env, encoding: 'utf8', timeout: 60000 });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Fresh-model Goldfish: 1 lessons, provider not set\..*Dry run: nothing was sent/s);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});
