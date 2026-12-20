'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { firstThumbNotice } = require('../scripts/update-command');

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-19T12:00:00Z');
const env = () => ({ HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'ft-')) });
const none = () => false;

test('nudges an install with no feedback, then waits a day', () => {
  const e = env();
  assert.match(firstThumbNotice({ env: e, now: NOW, hasFeedback: none }), /not learned a rule.*thumbgate capture --feedback=down/);
  assert.equal(firstThumbNotice({ env: e, now: NOW + DAY - 1, hasFeedback: none }), null);
  assert.match(firstThumbNotice({ env: e, now: NOW + DAY, hasFeedback: none }), /not learned a rule/);
});

test('names the running CLI file for plugin-only installs with no thumbgate on PATH', () => {
  const msg = firstThumbNotice({ env: env(), now: NOW, cliPath: '/plug/bin/cli.js', hasFeedback: none });
  assert.match(msg, /run: node ('|")\/plug\/bin\/cli\.js\1 capture --feedback=down/);
  assert.doesNotMatch(msg, /next repeat of it gets caught/);
});

test('quotes a CLI path with shell metacharacters', () => {
  const msg = firstThumbNotice({ env: env(), now: NOW, cliPath: "/a b/$x'y/cli.js", hasFeedback: none });
  if (process.platform !== 'win32') assert.ok(msg.includes(`node '/a b/$x'\\''y/cli.js'`));
});

test('stops after three showings', () => {
  const e = env();
  for (let i = 0; i < 3; i++) assert.ok(firstThumbNotice({ env: e, now: NOW + i * DAY, hasFeedback: none }));
  assert.equal(firstThumbNotice({ env: e, now: NOW + 3 * DAY, hasFeedback: none }), null);
});

test('silent once any feedback exists, with the off switch, or on error', () => {
  assert.equal(firstThumbNotice({ env: env(), now: NOW, hasFeedback: () => true }), null);
  assert.equal(firstThumbNotice({ env: { ...env(), THUMBGATE_VALUE_NOTICE: '0' }, now: NOW, hasFeedback: none }), null);
  assert.equal(firstThumbNotice({ env: env(), now: NOW, hasFeedback: () => { throw new Error('x'); } }), null);
});

test('hasCapturedFeedback counts only a thumbs-down, read from the real log files', () => {
  const { hasCapturedFeedback } = require('../scripts/update-command');
  const e = env();
  const dir = path.join(e.HOME, '.thumbgate');
  fs.mkdirSync(dir, { recursive: true });
  const log = path.join(dir, 'feedback-log.jsonl');
  const saved = process.env.THUMBGATE_FEEDBACK_DIR;
  process.env.THUMBGATE_FEEDBACK_DIR = dir;
  try {
    assert.equal(hasCapturedFeedback(e), false); // no log
    fs.writeFileSync(log, '');
    assert.equal(hasCapturedFeedback(e), false); // empty log
    fs.writeFileSync(log, JSON.stringify({ signal: 'positive' }) + '\n');
    assert.equal(hasCapturedFeedback(e), false); // thumbs-up only
    fs.appendFileSync(log, JSON.stringify({ signal: 'negative' }) + '\n');
    assert.equal(hasCapturedFeedback(e), true); // a thumbs-down
  } finally {
    if (saved === undefined) delete process.env.THUMBGATE_FEEDBACK_DIR; else process.env.THUMBGATE_FEEDBACK_DIR = saved;
  }
});

test('session-start shows the nudge once through bin/cli.js, then stays quiet', () => {
  const { spawnSync } = require('node:child_process');
  const e = env();
  const run = () => spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'cli.js'), 'session-start'], {
    env: { ...process.env, HOME: e.HOME, USERPROFILE: e.HOME, THUMBGATE_FEEDBACK_DIR: path.join(e.HOME, '.thumbgate'), THUMBGATE_NO_UPDATE_CHECK: '1' },
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.match(run().stdout, /not learned a rule/);
  assert.doesNotMatch(run().stdout, /not learned a rule/);
});
