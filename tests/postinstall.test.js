'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const path = require('path');
const { PRO_MONTHLY_PAYMENT_LINK } = require('../scripts/commercial-offer');

const POSTINSTALL = path.join(__dirname, '..', 'bin', 'postinstall.js');

function runPostinstall(envOverrides = {}) {
  const env = { ...process.env, ...envOverrides };
  // Delete CI vars unless explicitly set in overrides
  if (!('CI' in envOverrides)) delete env.CI;
  if (!('CONTINUOUS_INTEGRATION' in envOverrides)) delete env.CONTINUOUS_INTEGRATION;
  if (!('GITHUB_ACTIONS' in envOverrides)) delete env.GITHUB_ACTIONS;
  if (!('THUMBGATE_NO_NUDGE' in envOverrides)) delete env.THUMBGATE_NO_NUDGE;
  const result = spawnSync(process.execPath, [POSTINSTALL], {
    encoding: 'utf8',
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return {
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    exitCode: Number.isInteger(result.status) ? result.status : 1,
  };
}

function extractHttpUrls(text) {
  return Array.from(String(text || '').matchAll(/https:\/\/[^\s)]+/g), (match) => match[0]);
}

describe('postinstall banner', () => {
  it('stdout is empty (no MCP contamination)', () => {
    const { stdout } = runPostinstall();
    assert.equal(stdout, '', 'stdout should be empty');
  });

  it('includes trial banner and the team pilot request in stderr output', () => {
    const { stderr, exitCode } = runPostinstall();
    assert.equal(exitCode, 0);
    assert.ok(stderr.includes('ThumbGate'), 'should mention ThumbGate');
    assert.ok(stderr.includes('npx thumbgate'), 'should include quick start');
    assert.match(stderr, /full features for 7 days/i, 'should mention the trial without promoting a second paid offer');
    assert.match(stderr, /thumbgate\.ai\/dashboard/i, 'should include dashboard URL');
    assert.match(stderr, /unlimited rules/i, 'should list trial features');
    assert.match(stderr, /Lesson search/i, 'should mention lesson search');
    assert.match(stderr, /DPO export/i, 'should mention DPO export');
    assert.match(stderr, /thumbgate\.ai\/pilot/i, 'should include the team pilot URL');
    assert.match(stderr, /14-day pilot/i, 'should name the team pilot');
    assert.doesNotMatch(stderr, /\$499|thumbgate\.ai\/diagnostic/i, 'the $499 Setup Sprint is retired');
    assert.doesNotMatch(stderr, /\$19|Keep Pro/i);
    assert.doesNotMatch(stderr, /optional hosted API key/i);
  });

  it('exits silently in CI', () => {
    const { stdout, stderr, exitCode } = runPostinstall({ CI: 'true' });
    assert.equal(exitCode, 0);
    assert.equal(stdout.trim(), '', 'should produce no stdout in CI');
    assert.equal(stderr.trim(), '', 'should produce no stderr in CI');
  });

  it('exits silently with THUMBGATE_NO_NUDGE=1', () => {
    const { stdout, stderr, exitCode } = runPostinstall({ THUMBGATE_NO_NUDGE: '1' });
    assert.equal(exitCode, 0);
    assert.equal(stdout.trim(), '', 'should produce no stdout when nudge disabled');
    assert.equal(stderr.trim(), '', 'should produce no stderr when nudge disabled');
  });

  it('a global install with a stale hook runtime still exits 0 and prints the banner', () => {
    const fs = require('fs');
    const os = require('os');
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-postinstall-home-'));
    try {
      const pkgDir = path.join(home, '.thumbgate', 'runtime', 'node_modules', 'thumbgate');
      fs.mkdirSync(pkgDir, { recursive: true });
      fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ version: '0.0.1' }));
      const { stderr, exitCode } = runPostinstall({ HOME: home, USERPROFILE: home, npm_config_global: 'true', THUMBGATE_NO_AUTO_UPDATE: '1' });
      assert.equal(exitCode, 0);
      assert.ok(stderr.includes('ThumbGate'));
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('postinstall is banner only', () => {
  it('does not load the runtime updater or spawn anything', () => {
    const src = require('fs').readFileSync(POSTINSTALL, 'utf8');
    assert.ok(!/runtime-auto-update|child_process|spawn|exec\(|execSync|fetch\(|https?\.request/.test(src.replace(/https?:\/\/[^\s'`]+/g, '')));
  });
});
