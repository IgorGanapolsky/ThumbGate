'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { computePulse, pulseStyle, FLASH_MS, GLOW_MS } = require('../scripts/statusline-pulse');

const T = Date.UTC(2026, 11, 26, 14, 0, 0);

test('a thumb under 8 seconds old flashes and alternates every second', () => {
  const a = computePulse({ signal: 'up', at: T, now: T + 500 });
  const b = computePulse({ signal: 'up', at: T, now: T + 1500 });
  assert.equal(a.kind, 'up-flash');
  assert.notEqual(a.phase, b.phase);
  assert.ok(pulseStyle(a).includes('\u001b[7m'), 'phase 0 is reverse video');
  assert.ok(!pulseStyle(b).includes('\u001b[7m'));
});

test('thumbs down flash red, thumbs up flash green', () => {
  assert.ok(pulseStyle(computePulse({ signal: 'down', at: T, now: T + 100 })).includes('[91m'));
  assert.ok(pulseStyle(computePulse({ signal: 'up', at: T, now: T + 100 })).includes('[92m'));
});

test('after the flash window it glows steadily, then goes quiet after a minute', () => {
  assert.equal(computePulse({ signal: 'down', at: T, now: T + FLASH_MS + 1 }).kind, 'down-glow');
  assert.equal(computePulse({ signal: 'down', at: T, now: T + GLOW_MS }).kind, 'none');
  assert.equal(pulseStyle(computePulse({ signal: 'down', at: T, now: T + GLOW_MS })), '');
});

test('flash can be turned off and bad input is quiet', () => {
  assert.equal(computePulse({ signal: 'up', at: T, now: T + 1500, flash: false }).phase, 0);
  assert.equal(computePulse({}).kind, 'none');
  assert.equal(computePulse({ signal: 'up', at: T, now: T - 5 }).kind, 'none');
});

test('the real status line script lights up the counter of a fresh thumb', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-pulse-'));
  const project = path.join(home, 'proj');
  fs.mkdirSync(path.join(project, '.thumbgate'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: project });
  const now = Date.now();
  const row = { id: 'pulse_1', signal: 'negative', reviewOrigin: 'human', tags: ['user-prompt-thumbs'], context: 'Igor: bad', timestamp: new Date(now - 500).toISOString() };
  fs.writeFileSync(path.join(project, '.thumbgate', 'feedback-log.jsonl'), `${JSON.stringify(row)}\n`);
  const run = (extra) => execFileSync('bash', [path.join(__dirname, '..', 'scripts', 'statusline.sh')], {
    cwd: project,
    input: JSON.stringify({ cwd: project }),
    env: { PATH: process.env.PATH, HOME: home, THUMBGATE_FEEDBACK_DIR: path.join(project, '.thumbgate'), THUMBGATE_STATUSLINE_PLAIN: '1', ...extra },
    encoding: 'utf8',
  });
  const lit = run({ THUMBGATE_STATUSLINE_NOW: String(now) });
  assert.match(lit, /\u001b\[1m\u001b\[7m\u001b\[91m1/, 'down counter is bold reverse red');
  assert.doesNotMatch(run({ THUMBGATE_STATUSLINE_GAMIFY: '0' }), /\u001b\[7m/);
  fs.rmSync(home, { recursive: true, force: true });
});

test('effects are on by default and can be switched off by file or env', () => {
  const { resolveEffects, runCli } = require('../scripts/statusline-effects');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-fx-'));
  const env = { HOME: home };
  assert.deepEqual(resolveEffects(env), { gamify: true, flash: true });
  runCli(['--flash', 'off'], env, () => {});
  assert.deepEqual(resolveEffects(env), { gamify: true, flash: false });
  runCli(['off'], env, () => {});
  assert.deepEqual(resolveEffects(env), { gamify: false, flash: false });
  runCli(['on', '--flash', 'on'], env, () => {});
  assert.deepEqual(resolveEffects({ ...env, THUMBGATE_STATUSLINE_GAMIFY: '0' }), { gamify: false, flash: false });
  fs.rmSync(home, { recursive: true, force: true });
});
