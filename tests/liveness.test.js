'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const live = require('../scripts/liveness');
const { valueNotice } = require('../scripts/update-command');

function tmpEnv(extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-liveness-'));
  return { HOME: dir, ...extra };
}
const held = (n) => () => ({ totals: { held: n } });
const NOW = Date.UTC(2026, 11, 26);
const PLAIN = /^ThumbGate held 4 risky tool calls in the last 7 days\. See them: thumbgate recap$/;

test('every effect is on by default', () => {
  const env = tmpEnv();
  assert.equal(live.status({ env }).enabled, true);
  for (const name of Object.keys(live.EFFECTS)) assert.equal(live.isOn(name, { env }), true, name);
});

test('master switch off silences every effect and survives a re-read', () => {
  const env = tmpEnv();
  live.setLiveness(null, false, { env });
  for (const name of Object.keys(live.EFFECTS)) assert.equal(live.isOn(name, { env }), false, name);
  live.setLiveness('all', true, { env });
  assert.equal(live.isOn('saves', { env }), true);
});

test('one effect can be switched off alone and unknown names are refused', () => {
  const env = tmpEnv();
  live.setLiveness('glove', false, { env });
  assert.equal(live.isOn('glove', { env }), false);
  assert.equal(live.isOn('saves', { env }), true);
  assert.equal(live.glove('red', { env }), '');
  assert.throws(() => live.setLiveness('confetti', true, { env }), /Unknown effect/);
});

test('THUMBGATE_LIVENESS=0 overrides the stored settings for one process', () => {
  const env = tmpEnv({ THUMBGATE_LIVENESS: '0' });
  assert.equal(live.isOn('saves', { env }), false);
  assert.equal(live.status({ env }).envOverride, true);
});

test('settings written by other features are kept and malformed settings are not overwritten', () => {
  const env = tmpEnv();
  const file = path.join(env.HOME, '.thumbgate', 'settings.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ mcp: { defaultProfile: 'essential' } }));
  live.setLiveness('saves', false, { env });
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.mcp.defaultProfile, 'essential');
  assert.equal(saved.liveness.effects.saves, false);

  const badEnv = tmpEnv();
  const badFile = path.join(badEnv.HOME, '.thumbgate', 'settings.json');
  fs.mkdirSync(path.dirname(badFile), { recursive: true });
  fs.writeFileSync(badFile, '{ broken json');
  assert.throws(() => live.setLiveness('saves', false, { env: badEnv }));
  assert.equal(fs.readFileSync(badFile, 'utf8'), '{ broken json');
  assert.equal(live.livenessCmd(['saves', 'off'], { env: badEnv, out: () => {} }), 1);
});

test('session-start notice: glove and saved-you wording when on, byte-identical to the old text when off', () => {
  const on = valueNotice({ env: tmpEnv(), now: NOW, report: held(4) });
  assert.match(on, /^🔴 Stopped 4 risky commands this week, and each block stood\. ThumbGate held 4 risky tool calls in the last 7 days/);
  const offMaster = tmpEnv();
  live.setLiveness(null, false, { env: offMaster });
  assert.match(valueNotice({ env: offMaster, now: NOW, report: held(4) }), PLAIN);
  assert.match(valueNotice({ env: tmpEnv({ THUMBGATE_LIVENESS: '0' }), now: NOW, report: held(4) }), PLAIN);
});

test('glove off keeps the wording but drops only the glove', () => {
  const env = tmpEnv();
  live.setLiveness('glove', false, { env });
  assert.match(valueNotice({ env, now: NOW, report: held(1) }), /^Stopped one risky command this week, and each block stood\. ThumbGate held one risky/);
});

test('saves command reports only real counts and stays quiet about nothing', () => {
  const env = tmpEnv();
  const lines = [];
  const out = (t) => lines.push(t);
  assert.equal(live.savesCmd([], { env, out, report: { totals: { held: 0 } } }), 0);
  assert.match(lines.join('\n'), /^🟢 No risky tool call needed stopping in the last 7 days\.$/);
  lines.length = 0;
  live.savesCmd(['--since=2d'], { env, out, report: { totals: { held: 3, overridden: 1, rerunAllowed: 1 } } });
  const text = lines.join('\n');
  assert.match(text, /🔴 Stopped 3 risky commands in the last 2 days, and each block stood/);
  assert.match(text, /🟡 Almost: 2 blocks were let through/);
  lines.length = 0;
  live.setLiveness('closeCalls', false, { env });
  live.savesCmd([], { env, out, report: { totals: { held: 1, overridden: 1 } } });
  assert.doesNotMatch(lines.join('\n'), /Almost/);
});

test('saves command preserves sub-day durations and reports close calls when zero blocks held', () => {
  const env = tmpEnv();
  const lines = [];
  const out = (t) => lines.push(t);
  live.savesCmd(['--since=90m'], { env, out, report: { totals: { held: 0 } } });
  assert.match(lines.join('\n'), /^🟢 No risky tool call needed stopping in the last 90 minutes\.$/);

  lines.length = 0;
  live.savesCmd(['--since=12h'], { env, out, report: { totals: { blocks: 1, held: 0, overridden: 1, rerunAllowed: 0 } } });
  const text = lines.join('\n');
  assert.doesNotMatch(text, /No risky tool call needed stopping/);
  assert.match(text, /🟡 Stopped one risky command in the last 12 hours, but no block held\./);
  assert.match(text, /🟡 Almost: 1 block was let through after an override or a re-run\./);
  assert.match(text, /Details: thumbgate recap/);

  lines.length = 0;
  assert.equal(live.savesCmd(['--since', '2d'], { env, out, report: { totals: { held: 1 } } }), 0);
  assert.match(lines.join('\n'), /Stopped one risky command in the last 2 days/);

  for (const badArgs of [['--since'], ['--since='], ['--since=0d'], ['--since=bogus']]) {
    lines.length = 0;
    assert.equal(live.savesCmd(badArgs, { env, out, report: { totals: { held: 0 } } }), 1, JSON.stringify(badArgs));
    assert.match(lines.join('\n'), /Usage: thumbgate saves/);
  }
});

test('liveness command prints status and changes settings; bad input exits 1', () => {
  const env = tmpEnv();
  const lines = [];
  const out = (t) => lines.push(t);
  assert.equal(live.livenessCmd(['off'], { env, out }), 0);
  assert.match(lines.pop(), /^Liveness: off/);
  assert.equal(live.livenessCmd(['saves', 'on'], { env, out }), 0);
  assert.equal(live.livenessCmd(['bogus'], { env, out }), 1);
  assert.equal(live.livenessCmd(['confetti', 'on'], { env, out }), 1);
});

test('the real CLI runs both commands against an isolated home', () => {
  const { execFileSync } = require('node:child_process');
  const homeEnv = tmpEnv();
  const feedbackDir = path.join(homeEnv.HOME, '.thumbgate-feedback');
  const env = { ...process.env, ...homeEnv, THUMBGATE_FEEDBACK_DIR: feedbackDir, THUMBGATE_BLOCK_LOG: '0' };
  const cli = path.join(__dirname, '..', 'bin', 'cli.js');
  const status = execFileSync('node', [cli, 'liveness', 'off'], { env, encoding: 'utf8' });
  assert.match(status, /Liveness: off/);
  const savesEmpty = execFileSync('node', [cli, 'saves'], { env, encoding: 'utf8' });
  assert.match(savesEmpty, /No risky tool call needed stopping in the last 7 days\./);
  assert.doesNotMatch(savesEmpty, /🟢|🔴|🟡/);

  const auditPath = path.join(feedbackDir, 'audit-trail.jsonl');
  fs.mkdirSync(feedbackDir, { recursive: true });
  const nowIso = new Date().toISOString();
  fs.writeFileSync(auditPath, `${JSON.stringify({ timestamp: nowIso, decision: 'deny', gateId: 'force-push', toolName: 'Bash', toolInput: { command: 'git push --force origin main' } })}\n`);
  const savesOne = execFileSync('node', [cli, 'saves'], { env, encoding: 'utf8' });
  assert.match(savesOne, /Stopped one risky command in the last 7 days/);

  fs.appendFileSync(auditPath, `${JSON.stringify({ timestamp: nowIso, decision: 'deny', gateId: 'rm-rf-home', toolName: 'Bash', toolInput: { command: 'rm -rf ~' } })}\n`);
  const savesTwo = execFileSync('node', [cli, 'saves'], { env, encoding: 'utf8' });
  assert.match(savesTwo, /Stopped 2 risky commands in the last 7 days/);
});
