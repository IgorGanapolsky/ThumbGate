'use strict';
// Field report, 8 Dec 2026: CLI 1.90.8 on PATH, global 1.90.4, latest 1.91.0, MCP server version unknown.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const copies = require('../scripts/runtime-copies');

function fakeInstall(root, version) {
  fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'thumbgate', version }));
  fs.writeFileSync(path.join(root, 'bin', 'cli.js'), '#!/usr/bin/env node\n', { mode: 0o755 });
  return path.join(root, 'bin', 'cli.js');
}

test('the field-report machine is reported as mixed, naming each stale copy and the converge command', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-rc-'));
  const pathBin = fs.mkdtempSync(path.join(tmp, 'pathbin-'));
  fs.symlinkSync(fakeInstall(path.join(tmp, 'pkg-a'), '1.90.8'), path.join(pathBin, 'thumbgate'));
  const report = copies.runtimeReport({
    env: { PATH: pathBin, HOME: tmp },
    ownVersion: '1.91.0',
    latest: '1.91.0',
    run: () => { const g = path.join(tmp, 'global'); fakeInstall(path.join(g, 'thumbgate'), '1.90.4'); return g; },
    runtimeVersion: null,
    pinnedVersion: null,
    mcpServer: { version: '1.90.4', startedAt: '2026-12-08T10:00:00Z' },
  });
  assert.equal(report.mixed, true);
  assert.deepEqual(report.versions, ['1.90.4', '1.90.8', '1.91.0']);
  const roles = report.stale.map((c) => `${c.role}=${c.version}`).sort();
  assert.deepEqual(roles, ['cli on PATH=1.90.8', 'global npm install=1.90.4', 'mcp server (last started)=1.90.4']);
  assert.match(report.summary, /Mixed ThumbGate versions/);
  assert.match(report.summary, /thumbgate update/);
  assert.match(copies.formatRuntimeReport(report), /mcp server \(last started\)\s+1\.90\.4/);
});

test('copies that all agree report no stale copy', () => {
  const report = copies.runtimeReport({
    env: { PATH: '', HOME: os.tmpdir() }, ownVersion: '1.91.0', latest: '1.91.0',
    run: () => '', runtimeVersion: '1.91.0', pinnedVersion: null, mcpServer: { version: '1.91.0' },
  });
  assert.equal(report.mixed, false);
  assert.equal(report.stale.length, 0);
  assert.match(report.summary, /^All \d+ ThumbGate copies run 1\.91\.0/);
});

test('every copy older than the registry is stale even when the copies agree with each other', () => {
  const report = copies.runtimeReport({
    env: { PATH: '', HOME: os.tmpdir() }, ownVersion: '1.90.8', latest: '1.91.0',
    run: () => '', runtimeVersion: null, pinnedVersion: null, mcpServer: null,
  });
  assert.equal(report.behindLatest, true);
  assert.equal(report.stale.length, 1);
});

test('the MCP server records its version so doctor and agents can read which copy is serving', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-rc-home-'));
  assert.equal(copies.recordMcpServerVersion('1.91.0', { env: { HOME: home }, pid: 42 }), true);
  const row = copies.readMcpServerVersion({ HOME: home });
  assert.equal(row.version, '1.91.0');
  assert.equal(row.pid, 42);
  assert.equal(copies.readMcpServerVersion({ HOME: path.join(home, 'none') }), null);
});

test('copies that agree with each other but trail the registry say "behind the latest", not "mixed"', () => {
  const report = copies.runtimeReport({
    env: { PATH: '', HOME: os.tmpdir() }, ownVersion: '1.90.8', latest: '1.91.0',
    run: () => '', runtimeVersion: null, pinnedVersion: null, mcpServer: null,
  });
  assert.match(report.summary, /1\.90\.8 is behind the latest 1\.91\.0/);
  assert.doesNotMatch(report.summary, /Mixed/);
});

test('an old hook pin is a fallback, not a copy that runs, while a hook runtime exists', () => {
  const report = copies.runtimeReport({
    env: { PATH: '', HOME: os.tmpdir() }, ownVersion: '1.91.1', latest: '1.91.1',
    run: () => '', runtimeVersion: '1.91.1', pinnedVersion: '1.90.4', mcpServer: null,
  });
  assert.equal(report.mixed, false);
  assert.equal(report.stale.length, 0);
  assert.ok(report.copies.some((c) => c.role === 'hook fallback pin' && c.informational));
  const noRuntime = copies.runtimeReport({
    env: { PATH: '', HOME: os.tmpdir() }, ownVersion: '1.91.1', latest: '1.91.1',
    run: () => '', runtimeVersion: null, pinnedVersion: '1.90.4', mcpServer: null,
  });
  assert.equal(noRuntime.stale.length, 1, 'without a runtime the pin is what the hooks run');
});

test('a PATH entry that is not an executable file is not the cli the shell runs', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-rc-exec-'));
  const first = fs.mkdtempSync(path.join(tmp, 'first-'));
  const second = fs.mkdtempSync(path.join(tmp, 'second-'));
  fs.writeFileSync(path.join(first, 'thumbgate'), 'not executable', { mode: 0o644 });
  fs.mkdirSync(path.join(first, 'dir-case'));
  fs.symlinkSync(fakeInstall(path.join(tmp, 'pkg-b'), '1.91.0'), path.join(second, 'thumbgate'));
  const report = copies.runtimeReport({
    env: { PATH: [first, second].join(path.delimiter), HOME: tmp }, ownVersion: '1.91.0', latest: null,
    run: () => '', runtimeVersion: null, pinnedVersion: null, mcpServer: null,
  });
  const onPath = report.copies.filter((c) => /on PATH/.test(c.role));
  assert.equal(onPath.length, 1);
  assert.equal(onPath[0].role, 'cli on PATH');
});

test('a Windows npm shim resolves to the package beside it', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-rc-win-'));
  fakeInstall(path.join(tmp, 'node_modules', 'thumbgate'), '1.90.2');
  fs.writeFileSync(path.join(tmp, 'thumbgate.cmd'), '@echo off\r\n');
  // versionOfBin is private; the shim is covered through the report on a non-Windows host by naming it directly.
  const found = copies.versionOfBin(path.join(tmp, 'thumbgate.cmd'));
  assert.equal(found.version, '1.90.2');
});

test('the MCP path never shells out to npm: it reads the answer doctor kept', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-rc-cache-'));
  let calls = 0;
  const run = () => { calls += 1; const g = path.join(home, 'global'); fakeInstall(path.join(g, 'thumbgate'), '1.90.4'); return g; };
  const base = { env: { PATH: '', HOME: home }, ownVersion: '1.91.0', latest: null, runtimeVersion: null, pinnedVersion: null, mcpServer: null };
  const cold = copies.runtimeReport({ ...base, cacheOnly: true, run });
  assert.equal(calls, 0);
  assert.ok(!cold.copies.some((c) => c.role === 'global npm install'));
  copies.runtimeReport({ ...base, run });
  assert.equal(calls, 1);
  const warm = copies.runtimeReport({ ...base, cacheOnly: true, run });
  assert.equal(calls, 1, 'still no new call');
  assert.ok(warm.copies.some((c) => c.role === 'global npm install' && c.version === '1.90.4'));
});
