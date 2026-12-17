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

test('Kiro thumbs-up captures tool call + reply context, populates Keep Doing, records DPO down->up pair, and pre-approves non-blocking warnings', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-kiro-a-plus-'));
  const fbDir = path.join(dir, 'fb');
  const kiroDir = path.join(dir, '.kiro');
  fs.mkdirSync(fbDir, { recursive: true });
  fs.mkdirSync(path.join(kiroDir, 'steering'), { recursive: true });
  const env = { ...process.env, THUMBGATE_FEEDBACK_DIR: fbDir, KIRO_HOME: kiroDir, THUMBGATE_TELEMETRY: '0' };
  const sid = 'kiro-aplus-sess-1';

  // 1. Negative turn recorded first (for DPO down->up pairing).
  kiro.writeCachedReply(sid, 'Sent plain message without screenshot attachment.', {}, dir, env);
  const downRes = kiro.runKiroPromptHook(JSON.stringify({ prompt: '👎', kiro_session_id: sid, cwd: dir }), { cwd: dir, kiroDir, env });
  assert.equal(downRes.captured, true);
  assert.equal(downRes.signal, 'down');

  // 2. Next turn runs an MCP tool call + sends an improved reply, then gets a bare 👍.
  const preRes = await kiro.runKiroPreToolHook(JSON.stringify({
    tool_name: 'mcp__notify__post',
    tool_input: { channel: 'updates', attachment: '/tmp/annotated.png' },
    kiro_session_id: sid,
    cwd: dir,
  }), { cwd: dir, env });
  assert.equal(preRes.exitCode, 0);

  kiro.writeCachedReply(sid, 'Posted update with annotated screenshot and numbered steps.', {}, dir, env);
  const upRes = kiro.runKiroPromptHook(JSON.stringify({ prompt: '👍', kiro_session_id: sid, cwd: dir }), { cwd: dir, kiroDir, env });
  assert.equal(upRes.captured, true);
  assert.equal(upRes.signal, 'up');
  assert.equal(upRes.attachedPreviousReply, true);
  assert.ok(upRes.attachedToolCount >= 1);
  assert.ok(upRes.approvedPatternCount >= 1);
  assert.equal(upRes.recordedPair, true);

  // 3. Steering file auto-synced with Keep Doing + Preference Pairs (no bare "thumbs up").
  const md = fs.readFileSync(path.join(kiroDir, 'steering', 'thumbgate-lessons.md'), 'utf8');
  assert.match(md, /## Keep Doing \(Proven Positive Patterns\)/);
  assert.match(md, /\(1👍\).*mcp__notify__post.*annotated screenshot/i);
  assert.match(md, /## Preference Pairs \(Avoid → Prefer\)/);
  assert.match(md, /\*\*Avoid:\*\*.*without screenshot.*\*\*Prefer:\*\*.*annotated screenshot/i);

  // 4. Pattern is now recorded as approved (suppresses non-blocking warnings only, never hard-floor blocks).
  assert.equal(kiro.isKiroPatternApproved({ tool_name: 'mcp__notify__post', tool_input: {} }, 'mcp__notify__post', dir, env), true);

  fs.rmSync(dir, { recursive: true, force: true });
});
