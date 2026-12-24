'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  installedRuntimeBin,
  publishedCliShellCommand,
  runtimePrefixDir,
} = require('../scripts/published-cli');

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { runPublishedCli, runPublishedCliHelp } = require('../scripts/published-cli');

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tg user's home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const prefixDir = path.join(home, '.local');
  const bin = path.join(home, 'commands');
  const install = (file, name) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `#!/bin/sh\nprintf '%s\\n' '${name}' "$@"\n`, { mode: 0o755 });
  };
  const run = (args, opts) => spawnSync('/bin/sh', ['-c', publishedCliShellCommand('latest', args, opts)], {
    cwd: home, env: { HOME: home, PATH: bin }, encoding: 'utf8',
  });
  return { home, bin, install, prefixDir, run };
}

test('the local launcher takes priority over PATH for all hook commands and serve', (t) => {
  const { run, install, bin, prefixDir } = fixture(t);
  const file = installedRuntimeBin(prefixDir);
  assert.equal(file, path.join(prefixDir, 'bin', 'thumbgate'));
  assert.equal(runtimePrefixDir(), path.join(os.homedir(), '.local'));
  install(file, 'preferred');
  install(path.join(bin, 'thumbgate'), 'fallback');
  const args = ['serve', 'gate-check', 'hook-auto-capture', 'session-start', 'cache-update', 'statusline-render'];
  for (const sub of args) assert.equal(run([sub]).stdout, `preferred\n${sub}\n`);
  fs.unlinkSync(file);
  for (const sub of args) assert.equal(run([sub]).stdout, `fallback\n${sub}\n`);
});

test('shell and direct execution preserve literal arguments and custom prefix paths', (t) => {
  const { run, install, prefixDir } = fixture(t);
  install(installedRuntimeBin(prefixDir), 'local');
  const args = ['serve', "it's an argument", '$HOME', '$(echo injected)', '', 'a;b'];
  const expected = ['local', ...args, ''].join('\n');
  assert.equal(run(args, { prefixDir }).stdout, expected);
  assert.equal(runPublishedCli('1.0.0', args, { prefixDir }), expected);
  assert.equal(runPublishedCliHelp('1.0.0', { prefixDir }), 'local\nhelp\n');
});

test('missing local launchers fail closed with an installation hint', (t) => {
  const { run, prefixDir } = fixture(t);
  const result = run(['gate-check']);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /https:\/\/thumbgate\.ai\/install/);
  assert.equal(result.stdout, '');
  assert.throws(() => runPublishedCli('latest', ['help'], { prefixDir }), { code: 'ENOENT' });
});

test('generated shell commands never embed the generating machine home', () => {
  // Regression: runtimePrefixDir expanded os.homedir() at GENERATION time, so shared config
  // (.mcp.json entries, hook command lines) carried /Users/<generating-user>/.thumbgate and
  // failed with permission errors on every other machine. Shell strings must defer to $HOME.
  for (const args of [['serve'], ['--version'], []]) {
    const cmd = publishedCliShellCommand('1.29.2', args);
    assert.ok(!cmd.includes(os.homedir()),
      `generated shell command bakes in this machine's home: ${cmd.slice(0, 90)}`);
    assert.ok(cmd.includes('$HOME/.local/bin/thumbgate'),
      'shell command lost its runtime-expanded $HOME prefix');
  }
});
