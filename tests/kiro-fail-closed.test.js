'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const kiro = require('../scripts/kiro-integration');

test('Kiro PreToolUse fails closed (exit 2) on malformed JSON and non-object payloads', async () => {
  const malformed = await kiro.runKiroPreToolHook('{not valid json');
  assert.equal(malformed.exitCode, 2);
  assert.equal(malformed.decision, 'deny');
  assert.match(malformed.stderr, /fail-closed/i);

  const arrayPayload = await kiro.runKiroPreToolHook('[]');
  assert.equal(arrayPayload.exitCode, 2);
  assert.equal(arrayPayload.decision, 'deny');
});

test('Kiro PreToolUse maps MCP tools (including browseros-neo/run) and preserves JSON-stringified inputs', () => {
  const mapped = kiro.kiroToolToClaude('browseros-neo/run', JSON.stringify({ code: 'send()' }), '/tmp/proj');
  assert.equal(mapped.tool_name, 'browseros-neo/run');
  assert.deepEqual(mapped.tool_input, { code: 'send()' });
});

test('syncKiroSteering filters out vague bare signals like "thumbs down" and keeps real lessons', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-kiro-steer-'));
  const fbDir = path.join(dir, 'fb');
  const kiroDir = path.join(dir, '.kiro');
  fs.mkdirSync(fbDir, { recursive: true });
  fs.writeFileSync(path.join(fbDir, 'feedback-log.jsonl'), [
    JSON.stringify({ signal: 'negative', context: 'thumbs down', whatWentWrong: 'thumbs down' }),
    JSON.stringify({ signal: 'negative', context: '👎', whatWentWrong: '👎' }),
    JSON.stringify({ signal: 'negative', context: 'never force-push to main', whatToChange: 'Always push a feature branch instead of force-pushing main' }),
  ].join('\n') + '\n');

  const res = kiro.syncKiroSteering({ cwd: dir, feedbackDir: fbDir, kiroDir });
  assert.equal(res.lessonCount, 1);
  const md = fs.readFileSync(res.steeringPath, 'utf8');
  assert.match(md, /Always push a feature branch/);
  assert.equal(/\n- thumbs down\n/i.test(md), false, 'bare "thumbs down" must not pollute Kiro steering');
  fs.rmSync(dir, { recursive: true, force: true });
});
