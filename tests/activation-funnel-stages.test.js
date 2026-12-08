'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { summarizeActivationFunnel, recordActivationStage } = require('../scripts/activation-tracker');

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
