'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { notifyGateEvent, buildPayload, webhookUrl, shouldAlert } = require('../scripts/slack-gate-alert');

const HOOK = 'https://hooks.slack.com/services/T000/B000/xyz';

function env(extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-slack-'));
  return { THUMBGATE_SLACK_WEBHOOK_URL: HOOK, THUMBGATE_SLACK_ALERT_STATE: path.join(dir, 's.json'), ...extra };
}

function fakeSpawn(calls) {
  return (cmd, args, opts) => { calls.push({ cmd, args, opts }); return { on() {}, unref() {} }; };
}

test('only Slack incoming-webhook URLs are accepted', () => {
  assert.strictEqual(webhookUrl({}), null);
  assert.strictEqual(webhookUrl({ THUMBGATE_SLACK_WEBHOOK_URL: 'https://evil.example/hook' }), null);
  assert.strictEqual(webhookUrl({ THUMBGATE_SLACK_WEBHOOK_URL: 'http://hooks.slack.com/services/x' }), null);
  assert.strictEqual(webhookUrl({ THUMBGATE_SLACK_WEBHOOK_URL: HOOK }), HOOK);
});

test('blocks and approvals alert; warnings only when opted in', () => {
  assert.ok(shouldAlert('block', {}));
  assert.ok(shouldAlert('approve', {}));
  assert.ok(!shouldAlert('warn', {}));
  assert.ok(shouldAlert('warn', { THUMBGATE_SLACK_ALERT_WARN: '1' }));
  assert.ok(!shouldAlert('pass', { THUMBGATE_SLACK_ALERT_WARN: '1' }));
});

test('payload names gate, tool and project, redacts secrets, and never includes tool input', () => {
  const { text } = buildPayload({
    gateId: 'env-file-write',
    action: 'block',
    toolName: 'Bash',
    projectKey: 'acme-api',
    message: 'Blocked a write that sets api_key=FAKEFAKEFAKEFAKEFAKE1234 in .env',
  });
  assert.match(text, /blocked `Bash` in \*acme-api\* \(gate `env-file-write`\)/);
  assert.doesNotMatch(text, /FAKEFAKEFAKEFAKEFAKE1234/);
  assert.match(text, /👍 or 👎/);
});

test('off without a webhook, and throttled per gate and project', () => {
  const calls = [];
  assert.strictEqual(notifyGateEvent({ gateId: 'g', action: 'block' }, { env: {}, spawnFn: fakeSpawn(calls) }), false);
  const e = env();
  const now = 1_000_000;
  assert.strictEqual(notifyGateEvent({ gateId: 'g', action: 'block', projectKey: 'p' }, { env: e, spawnFn: fakeSpawn(calls), now }), true);
  assert.strictEqual(notifyGateEvent({ gateId: 'g', action: 'block', projectKey: 'p' }, { env: e, spawnFn: fakeSpawn(calls), now: now + 1000 }), false);
  assert.strictEqual(notifyGateEvent({ gateId: 'other', action: 'block', projectKey: 'p' }, { env: e, spawnFn: fakeSpawn(calls), now: now + 1000 }), true);
  assert.strictEqual(notifyGateEvent({ gateId: 'g', action: 'block', projectKey: 'p' }, { env: e, spawnFn: fakeSpawn(calls), now: now + 11 * 60 * 1000 }), true);
  assert.strictEqual(calls.length, 3);
  assert.ok(calls[0].args.includes('--deliver'));
  assert.match(calls[0].opts.env.THUMBGATE_SLACK_ALERT_PAYLOAD, /gate `g`/);
  assert.strictEqual(calls[0].opts.detached, true);
});

test('feedback buttons are opt-in and add a thumbs block under the alert', () => {
  const event = { gateId: 'env-file-write', action: 'block', toolName: 'Bash', projectKey: 'acme-api', message: 'Blocked a write' };
  assert.strictEqual(buildPayload(event, {}).blocks, undefined);
  const on = buildPayload(event, { THUMBGATE_SLACK_FEEDBACK_BUTTONS: '1' });
  assert.match(on.text, /gate `env-file-write`/);
  assert.doesNotMatch(on.text, /in your session/);
  assert.strictEqual(on.blocks[0].type, 'section');
  assert.strictEqual(on.blocks[1].type, 'context_actions');
  assert.strictEqual(on.blocks[1].elements[0].type, 'feedback_buttons');
});
