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
