'use strict';

// Doctor and `self-update --all` see every copy of ThumbGate on a machine, not just the one that runs the check.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const drift = require('../scripts/install-drift');
const readiness = require('../scripts/agent-readiness');

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function fakeHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-drift-'));
  const pkg = (version) => JSON.stringify({ name: 'thumbgate', version });
  write(path.join(home, '.thumbgate', 'runtime', 'node_modules', 'thumbgate', 'package.json'), pkg('1.90.6'));
  write(path.join(home, '.thumbgate', 'checkout', 'ThumbGate', 'package.json'), pkg('1.90.3'));
  // A global npm install: <prefix>/lib/node_modules/thumbgate/bin/cli.js, linked from <prefix>/bin/thumbgate.
  const globalDir = path.join(home, 'prefix', 'lib', 'node_modules', 'thumbgate');
  write(path.join(globalDir, 'package.json'), pkg('1.90.4'));
  write(path.join(globalDir, 'bin', 'cli.js'), '#!/usr/bin/env node\n');
  fs.mkdirSync(path.join(home, 'prefix', 'bin'), { recursive: true });
  fs.symlinkSync(path.join(globalDir, 'bin', 'cli.js'), path.join(home, 'prefix', 'bin', 'thumbgate'));
  for (const v of ['1.50.1', '1.80.0', '1.84.0']) write(path.join(home, '.cursor', 'extensions', `igorganapolsky.thumbgate-${v}`, 'package.json'), pkg(v));
  write(path.join(home, 'Library', 'LaunchAgents', 'com.thumbgate.main-hooks-ff.plist'),
    `<plist><dict><key>ProgramArguments</key><array><string>/bin/sh</string><string>${home}/workspace/ThumbGate-main-live/run.sh</string></array></dict></plist>`);
  write(path.join(home, 'Library', 'LaunchAgents', 'com.thumbgate.alive.plist'),
    `<plist><dict><string>${home}/.thumbgate/runtime</string></dict></plist>`);
  return { home, env: { PATH: path.join(home, 'prefix', 'bin') } };
}

test('scanInstalls lists every copy and what is behind', () => {
  const { home, env } = fakeHome();
  const scan = drift.scanInstalls({ home, env, packageVersion: '1.90.6' });
  assert.deepEqual(scan.copies.map((c) => [c.kind, c.version]).sort(), [
    ['checkout', '1.90.3'], ['cursor-extension', '1.84.0'], ['global', '1.90.4'], ['runtime', '1.90.6'],
  ]);
  assert.equal(scan.newest, '1.90.6');
  assert.deepEqual(scan.behind.map((c) => c.kind).sort(), ['checkout', 'cursor-extension', 'global']);
  assert.deepEqual(scan.staleExtensions.map((e) => e.version), ['1.80.0', '1.50.1']);
  assert.deepEqual(scan.deadLaunchAgents.map((a) => a.label), ['com.thumbgate.main-hooks-ff']);
  assert.equal(scan.drifted, true);
  assert.match(drift.describeDrift(scan).join(' '), /global npm install .* is 1\.90\.4/);
});

test('a machine with one current copy is not drifted', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-drift-clean-'));
  write(path.join(home, '.thumbgate', 'runtime', 'node_modules', 'thumbgate', 'package.json'), JSON.stringify({ name: 'thumbgate', version: '1.90.7' }));
  const scan = drift.scanInstalls({ home, env: { PATH: '' }, packageVersion: '1.90.7' });
  assert.equal(scan.drifted, false);
});

test('doctor reports other copies even when the runtime matches the running package', () => {
  const { home, env } = fakeHome();
  const saved = process.env.PATH;
  process.env.PATH = env.PATH;
  try {
    const summary = readiness.summarizeHookRuntime(home, '1.90.6');
    assert.equal(summary.stale, false);
    assert.equal(summary.drifted, true);
    assert.match(summary.recommendation, /other copies differ/);
    assert.match(summary.recommendation, /self-update --all/);
  } finally {
    process.env.PATH = saved;
  }
});

test('applyDriftFixes prunes old extensions, fast-forwards a clean checkout and disables a dead LaunchAgent', () => {
  const { home, env } = fakeHome();
  const scan = drift.scanInstalls({ home, env, packageVersion: '1.90.6' });
  const calls = [];
  const result = drift.applyDriftFixes(scan, { run: (cmd, args) => { calls.push([cmd, ...args]); return ''; } });
  assert.equal(fs.existsSync(path.join(home, '.cursor', 'extensions', 'igorganapolsky.thumbgate-1.50.1')), false);
  assert.equal(fs.existsSync(path.join(home, '.cursor', 'extensions', 'igorganapolsky.thumbgate-1.80.0')), false);
  assert.equal(fs.existsSync(path.join(home, '.cursor', 'extensions', 'igorganapolsky.thumbgate-1.84.0')), true);
  assert.equal(fs.existsSync(path.join(home, 'Library', 'LaunchAgents', 'com.thumbgate.main-hooks-ff.plist.disabled')), true);
  assert.equal(fs.existsSync(path.join(home, 'Library', 'LaunchAgents', 'com.thumbgate.alive.plist')), true);
  assert.ok(calls.some((c) => c[0] === 'git' && c.includes('pull')));
  assert.equal(result.failed.length, 0);
});

test('applyDriftFixes leaves a checkout with local changes alone', () => {
  const { home, env } = fakeHome();
  const scan = drift.scanInstalls({ home, env, packageVersion: '1.90.6' });
  const calls = [];
  const result = drift.applyDriftFixes(scan, { run: (cmd, args) => { calls.push([cmd, ...args]); return args.includes('status') ? ' M file.js\n' : ''; } });
  assert.match(result.failed.join(' '), /local changes/);
  assert.equal(calls.some((c) => c[0] === 'git' && c.includes('pull')), false);
});

test('a LaunchAgent path with an XML-escaped & is decoded, so a healthy agent is not marked dead', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-drift-amp-'));
  const real = path.join(home, 'R&D', 'run.sh');
  write(real, '#!/bin/sh\n');
  write(path.join(home, 'Library', 'LaunchAgents', 'com.thumbgate.amp.plist'),
    `<plist><dict><key>ProgramArguments</key><array><string>${home}/R&amp;D/run.sh</string></array><key>WorkingDirectory</key><string>${home}/R&amp;D</string></dict></plist>`);
  assert.deepEqual(drift.scanInstalls({ home, skipGlobal: true }).deadLaunchAgents, []);
});

test('applyDriftFixes keeps a LaunchAgent whose target came back before the disable step', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-drift-back-'));
  const target = path.join(home, 'later.sh');
  const plist = path.join(home, 'Library', 'LaunchAgents', 'com.thumbgate.later.plist');
  write(plist, `<plist><dict><key>ProgramArguments</key><array><string>${target}</string></array></dict></plist>`);
  const scan = drift.scanInstalls({ home, skipGlobal: true });
  assert.equal(scan.deadLaunchAgents.length, 1);
  write(target, '#!/bin/sh\n');
  const result = drift.applyDriftFixes(scan, { run: () => '' });
  assert.equal(fs.existsSync(plist), true);
  assert.equal(result.done.length, 0);
});

test('a LaunchAgent is dead only when ProgramArguments or WorkingDirectory is missing, not a log path', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-drift-la-'));
  const agents = path.join(home, 'Library', 'LaunchAgents');
  const real = path.join(home, 'bin', 'run.sh');
  write(real, '#!/bin/sh\n');
  write(path.join(agents, 'com.thumbgate.logs-missing.plist'),
    `<plist><dict><key>ProgramArguments</key><array><string>${real}</string></array><key>StandardOutPath</key><string>${home}/logs/out.log</string></dict></plist>`);
  write(path.join(agents, 'com.thumbgate.cwd-gone.plist'),
    `<plist><dict><key>ProgramArguments</key><array><string>${real}</string></array><key>WorkingDirectory</key><string>${home}/gone</string></dict></plist>`);
  assert.deepEqual(drift.scanInstalls({ home, skipGlobal: true }).deadLaunchAgents.map((a) => a.label), ['com.thumbgate.cwd-gone']);
});

test('doctor still reports drift when there is no hook runtime', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-drift-noruntime-'));
  write(path.join(home, '.thumbgate', 'checkout', 'ThumbGate', 'package.json'), JSON.stringify({ name: 'thumbgate', version: '1.0.0' }));
  write(path.join(home, 'Library', 'LaunchAgents', 'com.thumbgate.old.plist'),
    `<plist><dict><key>ProgramArguments</key><array><string>${home}/missing.sh</string></array></dict></plist>`);
  const summary = readiness.summarizeHookRuntime(home, '1.90.8');
  assert.equal(summary.present, false);
  assert.equal(summary.drifted, true);
});
