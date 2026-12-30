'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-notes-'));
process.env.THUMBGATE_FEEDBACK_DIR = root;

const { callTool, getExposedTools } = require('../adapters/mcp/server-stdio');
const { withDataScope } = require('../scripts/feedback-scope');
const { NOTES_FILE } = require('../scripts/hosted-notes');
const { checkFreeAllowance } = require('../scripts/free-account-key');

const hosted = { serverName: 'mcp-http' };
const tenant = (name) => {
  const feedbackDir = path.join(root, name);
  fs.mkdirSync(feedbackDir, { recursive: true });
  return { kind: 'tenant', feedbackDir, tenantId: name };
};
const text = (result) => result.content[0].text;

function snapshot(dir) {
  const files = {};
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath || entry.path, entry.name);
    files[path.relative(dir, file)] = fs.readFileSync(file);
  }
  return files;
}

const NOTE = { whatWentWrong: 'deployed zebra service without a health check', whatToChange: 'curl the health endpoint first' };

test('a note only appends: every other file and every earlier byte stays the same', async () => {
  await withDataScope(tenant('append'), async () => {
    const dir = path.join(root, 'append');
    await callTool('capture_feedback', { signal: 'down', context: 'zebra deploy', whatWentWrong: NOTE.whatWentWrong, whatToChange: NOTE.whatToChange }, hosted);
    await callTool('add_thumbs_down_note', NOTE, hosted);
    const before = snapshot(dir);
    const again = await callTool('add_thumbs_down_note', NOTE, hosted);
    assert.equal(again.structuredContent.accepted, true);
    const after = snapshot(dir);

    for (const [name, bytes] of Object.entries(before)) {
      // Every file that existed keeps its earlier bytes as a prefix (traces and logs may gain lines).
      assert.ok(after[name].subarray(0, bytes.length).equals(bytes), `${name} was rewritten`);
    }
    for (const store of ['memory-log.jsonl', 'feedback-log.jsonl', 'lessons.sqlite']) {
      if (before[store]) assert.equal(crypto.createHash('sha256').update(after[store]).digest('hex'), crypto.createHash('sha256').update(before[store]).digest('hex'), store);
    }
    assert.equal(after[NOTES_FILE].toString().trim().split('\n').length, 2);
  });
});

test('retrieve_lessons and recall return a saved note, and another account does not see it', async () => {
  await withDataScope(tenant('reader'), async () => {
    await callTool('add_thumbs_down_note', NOTE, hosted);
    const retrieved = JSON.parse(text(await callTool('retrieve_lessons', { toolName: 'Bash', actionContext: 'deploy the zebra service' }, hosted)));
    assert.match(retrieved[0].content, /curl the health endpoint first/);
    assert.match(text(await callTool('recall', { query: 'zebra deploy' }, hosted)), /curl the health endpoint first/);
    assert.doesNotMatch(text(await callTool('recall', { query: 'unrelated giraffe invoice' }, hosted)), /health endpoint/);
  });
  await withDataScope(tenant('other'), async () => {
    assert.doesNotMatch(text(await callTool('recall', { query: 'zebra deploy' }, hosted)), /health endpoint/);
  });
});

test('a vague note is not saved', async () => {
  await withDataScope(tenant('vague'), async () => {
    const result = await callTool('add_thumbs_down_note', { whatWentWrong: 'bad', whatToChange: 'fix it' }, hosted);
    assert.equal(result.structuredContent.accepted, false);
    assert.equal(fs.existsSync(path.join(root, 'vague', NOTES_FILE)), false);
  });
});

test('the tool is hosted only and labelled as a write that destroys nothing', async () => {
  assert.equal(getExposedTools(undefined).some((tool) => tool.name === 'add_thumbs_down_note'), false);
  await assert.rejects(callTool('add_thumbs_down_note', NOTE, { serverName: 'mcp' }), /hosted connector only/);
  const tool = getExposedTools(undefined, { hosted: true }).find((entry) => entry.name === 'add_thumbs_down_note');
  assert.equal(tool.annotations.readOnlyHint, false);
  assert.equal(tool.annotations.destructiveHint, false);
});

test('a free account spends the same two daily thumbs on notes and captures', () => {
  const feedbackDir = fs.mkdtempSync(path.join(root, 'free-'));
  const use = (toolName) => checkFreeAllowance({ key: 'k', toolName, feedbackDir, count: true });
  assert.equal(use('add_thumbs_down_note').allowed, true);
  assert.equal(use('capture_feedback').allowed, true);
  const third = use('add_thumbs_down_note');
  assert.equal(third.allowed, false);
  assert.match(third.message, /used up for today/);
});

test('two matching notes become a prevention rule and show in search and stats, without any file being rewritten', async () => {
  await withDataScope(tenant('rules'), async () => {
    const dir = path.join(root, 'rules');
    const read = async (name, args) => text(await callTool(name, args, hosted));
    for (let n = 0; n < 2; n++) await callTool('add_thumbs_down_note', { ...NOTE, tags: ['deploys'] }, hosted);
    const before = snapshot(dir);

    assert.match(await read('prevention_rules', {}), /## deploys[\s\S]*Rule: curl the health endpoint first/);
    const found = JSON.parse(await read('search_lessons', { query: 'zebra' }));
    assert.match(JSON.stringify(found.results), /health endpoint/);
    assert.equal(found.gap, undefined);
    assert.equal(found.totalLessons, 2);
    assert.doesNotMatch(await read('search_lessons', { query: 'zebra', category: 'learning' }), /health endpoint/);
    assert.doesNotMatch(await read('search_lessons', { query: 'zebra', tags: ['billing'] }), /health endpoint/);
    assert.equal((await callTool('feedback_stats', {}, hosted)).structuredContent.totalNegative, 2);
    assert.match(await read('feedback_summary', {}), /Negative: 2|2 thumbs/);

    const scope = { entityId: 'e', projectId: 'p', processId: 'a', sessionId: 's' };
    const retrieve = (extra) => read('retrieve_lessons', { toolName: 'Bash', actionContext: 'deploy zebra service', ...extra });
    // Like a connector thumb, a note has no scope: a scoped request treats it as it treats an unscoped lesson.
    assert.match(await retrieve({}), /health endpoint/);
    assert.doesNotMatch(await retrieve({ scope }), /health endpoint/);
    assert.doesNotMatch(await retrieve({ requireScope: true }).catch(() => ''), /health endpoint/);

    for (const [name, bytes] of Object.entries(before)) {
      assert.ok(snapshot(dir)[name].subarray(0, bytes.length).equals(bytes), `${name} was rewritten`);
    }
    for (const store of ['memory-log.jsonl', 'feedback-log.jsonl', 'prevention-rules.md']) assert.equal(fs.existsSync(path.join(dir, store)), Boolean(before[store]), store);
  });
});

test('the lesson export lists a note as a feedback event that sync-hosted picks up', async () => {
  await withDataScope(tenant('export'), async () => {
    await callTool('add_thumbs_down_note', NOTE, hosted);
    const bundle = require('../scripts/lesson-export').buildLessonExport({ feedbackDir: path.join(root, 'export') });
    const picked = require('../scripts/hosted-feedback-sync').selectHostedFeedback(bundle);
    assert.equal(picked.length, 1);
    assert.equal(picked[0].whatToChange, NOTE.whatToChange);
    // A note names no project, so a project export never claims it.
    const scoped = require('../scripts/lesson-export').buildLessonExport({ feedbackDir: path.join(root, 'export'), projectKey: 'some-project' });
    assert.equal(scoped.lessonCount, 0);
  });
});

test('Claude is offered the note tool and told to prefer it; ChatGPT keeps the tools and instructions it had', async () => {
  const { startServer } = require('../src/api/server');
  const key = 'tg_local_note_test';
  process.env.THUMBGATE_API_KEY = key;
  const server = await startServer({ port: 0 });
  const rpc = async (userAgent, method, params) => {
    const res = await fetch(`http://127.0.0.1:${server.port}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, 'user-agent': userAgent },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    return (await res.json()).result;
  };
  try {
    const start = (agent, name) => rpc(agent, 'initialize', { clientInfo: { name, version: '1' } });
    const names = async (agent) => (await rpc(agent, 'tools/list', {})).tools.map((tool) => tool.name);
    const claude = (await start('Claude-User', 'claude-ai')).instructions;
    const chatgpt = (await start('openai-mcp/1.0.0', 'openai-mcp')).instructions;

    assert.match(claude, /Save a thumbs-down with add_thumbs_down_note/);
    assert.ok((await names('Claude-User')).includes('add_thumbs_down_note'));
    assert.match(chatgpt, /confirm storage on hosted ThumbGate before calling capture_feedback\./);
    assert.doesNotMatch(chatgpt, /add_thumbs_down_note/);
    const listed = await names('openai-mcp/1.0.0');
    assert.ok(listed.includes('capture_feedback'));
    assert.ok(!listed.includes('add_thumbs_down_note'));
  } finally {
    await new Promise((resolve) => server.server.close(resolve));
    delete process.env.THUMBGATE_API_KEY;
  }
});

test('a pasted transcript is refused, short search words are kept, and old notes are never dropped', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const notes = require('../scripts/hosted-notes');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-notes-'));
  const refused = notes.addThumbsDownNote(dir, {
    whatWentWrong: '<task-notification> a pasted transcript', whatToChange: 'write it in plain words',
  });
  assert.equal(refused.accepted, false);

  notes.addThumbsDownNote(dir, { whatWentWrong: 'skipped the CI run', whatToChange: 'wait for checks' });
  notes.addThumbsDownNote(dir, { whatWentWrong: 'renamed the zebra deployment', whatToChange: 'keep the old name' });
  const found = notes.matchNotes(dir, ['ci'], 5);
  assert.deepEqual(found.map((note) => note.whatWentWrong), ['skipped the CI run']);
  assert.deepEqual(notes.matchNotes(dir, [], 5), []);
  assert.equal(notes.matchNotes(dir, null, 5).length, 2);

  const line = (i) => JSON.stringify({ id: `fb_note_${i}`, whatWentWrong: 'x y z', whatToChange: 'a b c' });
  fs.appendFileSync(path.join(dir, notes.NOTES_FILE), `${Array.from({ length: 2100 }, (_, i) => line(i)).join('\n')}\n`);
  assert.equal(notes.readNotes(dir).length, 2102);
});
