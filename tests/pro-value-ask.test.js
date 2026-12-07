'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  PRO_ASK_QUESTION: QUESTION,
  PRO_ASK_STATE_FILE: STATE_FILE,
  PRO_ASK_MAX_ANSWER: MAX_ANSWER,
  proAskSkipReason: skipReason,
  cleanProAnswer: cleanAnswer,
  maybeAskProValue,
} = require('../scripts/first-block-upsell');

const tty = () => ({ isTTY: true, chunks: [], write(s) { this.chunks.push(s); return true; } });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tg-pro-ask-'));
const notPro = () => false;

test('asks once, sends the answer anonymously, then never asks again', async () => {
  const stateDir = tmp();
  const stdout = tty();
  const sent = [];
  const first = await maybeAskProValue({
    env: { HOME: tmp() }, stdin: { isTTY: true }, stdout, stateDir, isPro: notPro,
    prompt: async () => '  Team-wide rules   synced across laptops ',
    send: async (meta) => { sent.push(meta); return true; },
  });
  assert.deepEqual(first, { asked: true, outcome: 'answered', sent: true });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].reasonDetail, 'Team-wide rules synced across laptops');
  assert.equal(sent[0].source, 'init');
  assert.deepEqual(Object.keys(sent[0]).sort(), ['reasonDetail', 'source', 'utmCampaign', 'utmMedium']);
  assert.ok(stdout.chunks.join('').includes(QUESTION));
  assert.equal(JSON.parse(fs.readFileSync(path.join(stateDir, STATE_FILE), 'utf8')).outcome, 'answered');

  const second = await maybeAskProValue({
    env: { HOME: tmp() }, stdin: { isTTY: true }, stdout: tty(), stateDir, isPro: notPro,
    prompt: async () => { throw new Error('must not prompt twice'); },
    send: async () => { throw new Error('must not send'); },
  });
  assert.deepEqual(second, { asked: false, outcome: 'already_asked', sent: false });
});

test('Enter skips, sends nothing, and records the skip', async () => {
  const stateDir = tmp();
  let sends = 0;
  const result = await maybeAskProValue({
    env: { HOME: tmp() }, stdin: { isTTY: true }, stdout: tty(), stateDir, isPro: notPro,
    prompt: async () => '   ', send: async () => { sends += 1; return true; },
  });
  assert.deepEqual(result, { asked: true, outcome: 'skipped', sent: false });
  assert.equal(sends, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(stateDir, STATE_FILE), 'utf8')).outcome, 'skipped');
});

test('pro-ask command (force) asks again even after a skip', async () => {
  const stateDir = tmp();
  fs.writeFileSync(path.join(stateDir, STATE_FILE), '{"outcome":"skipped"}\n');
  const result = await maybeAskProValue({
    env: { HOME: tmp() }, stdin: { isTTY: true }, stdout: tty(), stateDir, isPro: notPro, force: true, source: 'pro_ask_command',
    prompt: async () => 'audit log export', send: async (meta) => meta.source === 'pro_ask_command',
  });
  assert.equal(result.outcome, 'answered');
});

test('a failed send is reported honestly and not retried', async () => {
  const stateDir = tmp();
  const stdout = tty();
  const result = await maybeAskProValue({
    env: { HOME: tmp() }, stdin: { isTTY: true }, stdout, stateDir, isPro: notPro,
    prompt: async () => 'cheaper', send: async () => { throw new Error('offline'); },
  });
  assert.deepEqual(result, { asked: true, outcome: 'answer_not_sent', sent: false });
  assert.match(stdout.chunks.join(''), /Could not send that/);
});

test('never asks in CI, without a TTY, when opted out, with telemetry off, or for Pro', () => {
  const base = { stdin: { isTTY: true }, stdout: { isTTY: true }, stateDir: tmp(), isPro: notPro };
  assert.equal(skipReason({ ...base, env: { HOME: tmp(), THUMBGATE_NO_PRO_ASK: '1' } }), 'opted_out');
  assert.equal(skipReason({ ...base, env: { HOME: tmp(), THUMBGATE_NO_TELEMETRY: '1' } }), 'telemetry_off');
  assert.equal(skipReason({ ...base, env: { HOME: tmp(), DO_NOT_TRACK: '1' } }), 'telemetry_off');
  assert.equal(skipReason({ ...base, env: { HOME: tmp(), CI: 'true' } }), 'ci');
  assert.equal(skipReason({ ...base, env: { HOME: tmp() }, stdin: { isTTY: false } }), 'not_tty');
  assert.equal(skipReason({ ...base, env: { HOME: tmp() }, stdout: {} }), 'not_tty');
  assert.equal(skipReason({ ...base, env: { HOME: tmp() }, isPro: () => true }), 'pro');
  assert.equal(skipReason({ ...base, env: { HOME: tmp() } }), null);
  assert.equal(skipReason({ ...base, env: { HOME: tmp() } }), null, 'usage pings off by default must not stop the Pro question');
  const homeOff = tmp();
  fs.mkdirSync(path.join(homeOff, '.thumbgate'), { recursive: true });
  fs.writeFileSync(path.join(homeOff, '.thumbgate', 'telemetry.json'), '{"enabled":false}');
  assert.equal(skipReason({ ...base, env: { HOME: homeOff } }), 'telemetry_off', 'an explicit off still stops it');
});

test('answers are collapsed to one line and capped', () => {
  assert.equal(cleanAnswer('a\n\nb\tc'), 'a b c');
  assert.equal(cleanAnswer('x'.repeat(500)).length, MAX_ANSWER);
  assert.equal(cleanAnswer(undefined), '');
});
