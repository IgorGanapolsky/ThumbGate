'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { summarizeActivationFunnel, summarizeFirstBlockEvents, recordActivationStage } = require('../scripts/activation-tracker');

const D = 24 * 60 * 60 * 1000;
const T = Date.parse('2026-12-01T12:00:00Z');
const ev = (installId, eventType, dt = 0, extra = {}) => ({ installId, eventType, clientType: 'cli', receivedAt: new Date(T + dt).toISOString(), ...extra });

test('a quickstart demo never counts as activation', () => {
  const f = summarizeActivationFunnel([
    ev('demo-only', 'demo_done', 0, { demo: true }),
    ev('demo-tagged', 'first_block', 0, { demo: true }),
  ]);
  assert.equal(f.activatedInstalls, 0);
  assert.equal(f.funnelStages.demoDoneInstalls, 2);
  assert.equal(f.funnelStages.realDenyInstalls, 0);
  assert.equal(f.cliInstalls, 2);
});

test('the funnel splits demo, hook verified, real warn, real deny and return', () => {
  const f = summarizeActivationFunnel([
    ev('a', 'demo_done', 0, { demo: true }),
    ev('a', 'hook_verified', 1000),
    ev('a', 'real_warn', 2000),
    ev('a', 'cli_pro_view', 2 * D),
    ev('b', 'hook_verified', 0),
    ev('b', 'first_block', 1000),
    ev('c', 'hook_verified', 0),
  ]);
  assert.deepEqual(f.funnelStages, {
    demoDoneInstalls: 1,
    hookVerifiedInstalls: 3,
    realWarnInstalls: 1,
    realDenyInstalls: 1,
    realWarnOrDenyInstalls: 2,
    returnedLaterDayInstalls: 1,
  });
});

test('recordActivationStage sends each stage once per install', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-stage-'));
  const sent = [];
  const track = (name) => { sent.push(name); return true; };
  const env = { THUMBGATE_STATE_DIR: dir };
  assert.equal(recordActivationStage('hook_verified', { env, stateDir: dir, track }), true);
  assert.equal(recordActivationStage('hook_verified', { env, stateDir: dir, track }), false);
  assert.equal(recordActivationStage('real_warn', { env, stateDir: dir, track }), true);
  assert.equal(recordActivationStage('first_block', { env, stateDir: dir, track }), false, 'not a stage');
  assert.deepEqual(sent, ['hook_verified', 'real_warn']);
  assert.equal(recordActivationStage('hook_verified', { env: { THUMBGATE_SANDBOX_EVAL: '1' }, stateDir: dir, track }), false);
});

test('stages are not marked while telemetry is off, and the demo never records one', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-stage-off-'));
  const env = { THUMBGATE_STATE_DIR: dir, THUMBGATE_NO_TELEMETRY: '1' };
  assert.equal(recordActivationStage('hook_verified', { env, stateDir: dir }), false);
  assert.equal(fs.existsSync(path.join(dir, 'activation-stages.json')), false, 'no marker while pings are off');
  const sent = [];
  const track = (name) => { sent.push(name); return true; };
  assert.equal(recordActivationStage('hook_verified', { env: { THUMBGATE_DEMO: '1' }, stateDir: dir, track }), false);
  assert.deepEqual(sent, []);
});

// The real shape of the 2026-12-16 run: [seconds after the first one, release].
const SWEEP = [[0, '1.60.0'], [8, '1.60.0'], [64, '1.58.6'], [72, '1.58.6'], [190, '1.45.0'], [201, '1.48.0'], [207, '1.55.0'],
  [213, '1.56.0'], [221, '1.58.2'], [229, '1.57.1'], [234, '1.57.0'], [245, '1.57.0']];
const sweepRows = (extra = {}) => SWEEP.map(([s, version], i) => ev(`s${i}`, 'first_block', s * 1000, { version, platform: 'darwin', minutesSinceInstall: 0, ...extra }));

test('a script trying many releases in a row is not counted as activated installs', () => {
  const real = ev('person', 'first_block', 3 * D, { version: '1.77.1', platform: 'linux', minutesSinceInstall: 0 });
  const f = summarizeActivationFunnel([...sweepRows(), real]);
  assert.equal(f.activatedInstalls, 1);
  assert.equal(f.cliInstalls, 1);
  assert.equal(f.versionSweepInstallsExcluded, SWEEP.length);
  assert.equal(summarizeFirstBlockEvents([...sweepRows(), real]).count, 1);
});

test('real installs that only look a little like a sweep still count', () => {
  const kept = (rows) => {
    const f = summarizeActivationFunnel(rows);
    assert.equal(f.versionSweepInstallsExcluded, 0);
    assert.equal(f.activatedInstalls, rows.length);
  };
  // A team rollout: many new installs at once, all on the current release.
  kept(sweepRows({ version: '1.103.0' }));
  // Old releases over days, not minutes.
  kept(sweepRows().map((e, i) => ({ ...e, receivedAt: new Date(T + i * D).toISOString() })));
  // Installs in use for a while before the first block, or of unknown age.
  kept(sweepRows({ minutesSinceInstall: 40 }));
  kept(sweepRows({ minutesSinceInstall: undefined }));
  // Too few to be sure.
  kept(sweepRows().slice(0, 4));
});
