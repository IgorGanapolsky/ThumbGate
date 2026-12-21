'use strict';

// Exercise the published Action payload on loopback. No chat session or live GPT is involved.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const yaml = require('js-yaml');

const spec = yaml.load(fs.readFileSync(path.join(__dirname, '../adapters/chatgpt/openapi.yaml'), 'utf8'));
const route = '/v1/feedback/capture';
const operation = spec.paths[route].post;
const input = spec.components.schemas.CaptureFeedbackRequest;

test('ChatGPT captureFeedback distinguishes a logged thumb, a promoted lesson and a failed request', async t => {
  assert.equal(operation.operationId, 'captureFeedback');
  assert.match(operation.responses['200'].description, /promoted is true/);
  assert.match(operation.responses['422'].description, /rejected/i);
  assert.equal(operation.requestBody.content['application/json'].schema.$ref, '#/components/schemas/CaptureFeedbackRequest');
  assert.equal(input.properties.source.default, 'chatgpt_gpt');

  const canonical = yaml.load(fs.readFileSync(path.join(__dirname, '../config/openapi/openapi.yaml'), 'utf8'));
  assert.deepEqual(operation, canonical.paths[route].post);
  assert.deepEqual(input, canonical.components.schemas.CaptureFeedbackRequest);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-gpt-'));
  t.mock.method(os, 'homedir', () => dir);
  const [key, captureKey] = [randomUUID(), randomUUID()];
  const originalEnv = process.env;
  process.env = {
    HOME: dir, USERPROFILE: dir, PATH: originalEnv.PATH, NODE_ENV: 'test',
    NODE_TEST_CONTEXT: originalEnv.NODE_TEST_CONTEXT || 'child-v8',
    THUMBGATE_DISABLE_TELEMETRY: '1', THUMBGATE_AGGREGATE_FEEDBACK: '0',
    THUMBGATE_API_KEY: key, THUMBGATE_CAPTURE_KEY: captureKey, THUMBGATE_FEEDBACK_DIR: dir,
    _TEST_THUMBGATE_FALLBACK_FEEDBACK_DIR: dir, _TEST_LEGACY_FEEDBACK_DIR: dir,
    _TEST_API_KEYS_PATH: path.join(dir, 'keys.json'),
    _TEST_FUNNEL_LEDGER_PATH: path.join(dir, 'funnel.jsonl'),
    _TEST_REVENUE_LEDGER_PATH: path.join(dir, 'revenue.jsonl'),
  };
  let handle;
  t.after(async () => {
    try {
      if (handle) {
        handle.server.closeAllConnections();
        await new Promise(resolve => handle.server.close(resolve));
        await new Promise(resolve => setImmediate(resolve));
        await require('../scripts/feedback-loop').waitForBackgroundSideEffects();
      }
    } finally {
      process.env = originalEnv;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  handle = await require('../src/api/server').startServer({ host: '127.0.0.1', port: 0 });
  const rows = file => fs.readFileSync(path.join(dir, file + '.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  async function submit(values, token = key) {
    const payload = { ...values, source: 'chatgpt_gpt' };
    for (const prop of Object.keys(payload)) assert.ok(input.properties[prop], prop);
    const headers = { 'content-type': 'application/json' };
    if (token) headers.authorization = 'Bearer ' + token;
    const res = await fetch('http://127.0.0.1:' + handle.port + route, {
      method: 'POST', headers, redirect: 'error', body: JSON.stringify(payload),
    });
    assert.ok(operation.responses[res.status], 'undocumented status ' + res.status);
    return { status: res.status, body: await res.json() };
  }

  const bare = await submit({ signal: 'up', context: 'thumbs up' });
  assert.equal(bare.status, 200);
  assert.equal(bare.body.status, 'clarification_required');
  assert.equal(bare.body.accepted, true);
  assert.equal(bare.body.promoted, false);
  assert.ok(bare.body.prompt);
  assert.ok(bare.body.feedbackId);
  assert.equal(bare.body.feedbackId, bare.body.feedbackEvent.id);
  assert.equal(rows('feedback-log')[0].id, bare.body.feedbackId);
  for (const values of [
    { signal: 'up', context: 'Build verification', whatWorked: 'Run the regression test before claiming the build passed.' },
    { signal: 'down', context: 'Incomplete documentation', whatWentWrong: 'The guide omitted the install command.',
      whatToChange: 'Include the exact install command before the verification step.' },
  ]) {
    const { status, body } = await submit(values);
    assert.equal(status, 200);
    assert.equal(body.status, 'promoted');
    assert.equal(body.promoted, true);
    assert.equal(body.accepted, true);
    const id = body.feedbackId;
    assert.ok(id && id === body.feedbackEvent.id);
    const saved = rows('feedback-log').filter(row => row.id === id);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].signal, values.signal === 'up' ? 'positive' : 'negative');
    assert.equal(saved[0].context, values.context);
    const lessons = rows('memory-log').filter(row => row.sourceFeedbackId === id);
    assert.equal(lessons.length, 1);
    assert.equal(lessons[0].id, body.memoryRecord.id);
  }

  const invalid = await submit({ signal: 'unknown' });
  assert.equal(invalid.status, 422);
  assert.equal(invalid.body.accepted, false);
  assert.equal(invalid.body.feedbackId, null);

  const denied = await submit({ signal: 'down', context: 'Missing source evidence.' }, null);
  assert.equal(denied.status, 401);
  assert.ok(!denied.body.accepted && !denied.body.promoted);
  assert.equal(rows('feedback-log').length, 3);
  assert.equal(rows('memory-log').length, 2);

  // Limited access confirms a write by ID without returning context or lesson text.
  const limited = await submit({ signal: 'up', context: 'Documentation tests',
    whatWorked: 'Verify each link before publishing the release guide.' }, captureKey);
  assert.equal(limited.status, 200);
  const events = rows('feedback-log');
  assert.equal(events.length, 4);
  assert.ok(events[3].id);
  assert.deepEqual(limited.body, { accepted: true, promoted: true, feedbackId: events[3].id });
  assert.equal(rows('memory-log').filter(row => row.sourceFeedbackId === limited.body.feedbackId).length, 1);
});
