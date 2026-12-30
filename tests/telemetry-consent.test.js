'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { telemetryOff, telemetryState, setTelemetry, consentFile } = require('../scripts/cli-telemetry');

const CLI = path.join(__dirname, '..', 'bin', 'cli.js');
const home = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tg-consent-'));

test('pings are off by default: no env, no saved choice', () => {
  const env = { HOME: home() };
  assert.equal(telemetryOff(env), true);
  assert.equal(telemetryState(env).enabled, false);
});

test('THUMBGATE_TELEMETRY=1 or a saved "on" turns them on', () => {
  assert.equal(telemetryOff({ HOME: home(), THUMBGATE_TELEMETRY: '1' }), false);
  const env = { HOME: home() };
  setTelemetry(true, env);
  assert.equal(telemetryOff(env), false);
  assert.ok(fs.existsSync(consentFile(env)));
  setTelemetry(false, env);
  assert.equal(telemetryOff(env), true);
});

test('THUMBGATE_NO_TELEMETRY=1 and DO_NOT_TRACK=1 win over both ways of turning it on', () => {
  const env = { HOME: home() };
  setTelemetry(true, env);
  assert.equal(telemetryOff({ ...env, THUMBGATE_NO_TELEMETRY: '1' }), true);
  assert.equal(telemetryOff({ ...env, DO_NOT_TRACK: '1' }), true);
  assert.equal(telemetryOff({ ...env, THUMBGATE_TELEMETRY: '1', DO_NOT_TRACK: '1' }), true);
});

test('a broken consent file means off, never on', () => {
  const env = { HOME: home() };
  fs.mkdirSync(path.dirname(consentFile(env)), { recursive: true });
  fs.writeFileSync(consentFile(env), '{not json');
  assert.equal(telemetryOff(env), true);
  fs.writeFileSync(consentFile(env), JSON.stringify({ enabled: 'yes' }));
  assert.equal(telemetryOff(env), true);
});

test('thumbgate telemetry status/on/off reads and saves the choice', () => {
  const h = home();
  const env = { PATH: process.env.PATH, HOME: h, USERPROFILE: h, NODE_TEST_CONTEXT: '1' };
  const run = (arg) => spawnSync(process.execPath, [CLI, 'telemetry', ...(arg ? [arg] : [])], { env, encoding: 'utf8' });
  assert.match(run().stdout, /Anonymous usage pings: OFF \(not turned on \(the default\)\)/);
  assert.match(run('on').stdout, /Anonymous usage pings: ON \(you ran `thumbgate telemetry on`\)/);
  assert.match(run('status').stdout, /ON/);
  assert.match(run('off').stdout, /Anonymous usage pings: OFF \(you ran `thumbgate telemetry off`\)/);
  const bad = run('maybe');
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /Usage: thumbgate telemetry/);
});

test('init says once how to turn pings on, and stays silent after an explicit no', () => {
  const h = home();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-init-optin-'));
  spawnSync('git', ['init', '-q'], { cwd });
  // The last run opts in and init then really pings. Without a dead address here every CI run of this file reached
  // thumbgate.ai as a new "real_user" install (Dec 21, 2026: 230 of that week's 263 reported installs were this test).
  const base = { PATH: process.env.PATH, HOME: h, USERPROFILE: h, NODE_TEST_CONTEXT: '1', THUMBGATE_API_URL: 'http://127.0.0.1:1' };
  const init = (extra = {}) => spawnSync(process.execPath, [CLI, 'init'], { cwd, env: { ...base, ...extra }, encoding: 'utf8', timeout: 120000 });
  const note = /Anonymous usage counts are off \(the default\)/;
  const piped = init().stdout;
  assert.match(piped, note, 'never chose: show how to opt in');
  assert.match(piped, /Left off\. To turn on later: thumbgate telemetry on/, 'a pipe is never asked and never turned on');
  assert.doesNotMatch(init({ DO_NOT_TRACK: '1' }).stdout, note, 'DO_NOT_TRACK is a no');
  setTelemetry(false, { HOME: h });
  assert.doesNotMatch(init().stdout, note, 'an explicit off is never asked again');
  setTelemetry(true, { HOME: h });
  assert.doesNotMatch(init().stdout, note, 'already on: nothing to ask');
});

test('telemetryRefused is true only after an explicit no, never for the default', () => {
  const { telemetryRefused, setTelemetry } = require('../scripts/cli-telemetry');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-refused-'));
  assert.equal(telemetryRefused({ HOME: home }), false, 'default is off but not refused');
  assert.equal(telemetryRefused({ HOME: home, DO_NOT_TRACK: '1' }), true);
  assert.equal(telemetryRefused({ HOME: home, THUMBGATE_NO_TELEMETRY: '1' }), true);
  setTelemetry(false, { HOME: home });
  assert.equal(telemetryRefused({ HOME: home }), true, 'an explicit off is a refusal');
  setTelemetry(true, { HOME: home });
  assert.equal(telemetryRefused({ HOME: home }), false);
});
