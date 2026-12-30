'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const PLUGIN = path.join(ROOT, 'plugins', 'cursor-marketplace');
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-plugin-local-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'installed repo');
  const plugin = path.join(repo, 'plugins', 'cursor-marketplace');
  const home = path.join(dir, 'home');
  const work = path.join(dir, 'work');
  const tools = path.join(dir, 'tools');
  for (const d of [path.join(repo, 'bin'), path.join(plugin, 'scripts'), home, work, tools]) {
    fs.mkdirSync(d, { recursive: true });
  }
  for (const name of ['bash', 'sh', 'dirname', 'grep', 'mktemp', 'cat', 'rm', 'sleep', 'pgrep', 'ps', 'tr']) {
    const found = cp.spawnSync('/bin/sh', ['-c', 'command -v "$1"', 'sh', name], { encoding: 'utf8' }).stdout.trim();
    if (found && path.isAbsolute(found)) fs.symlinkSync(found, path.join(tools, name));
  }
  fs.symlinkSync(process.execPath, path.join(tools, 'node'));
  const executable = (file, body) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '#!/bin/bash\n' + body + '\n', { mode: 0o755 });
  };
  const downloadMarker = path.join(dir, 'download-attempted');
  for (const name of ['npx', 'npm']) {
    executable(path.join(tools, name), "echo \"$0\" >> '" + downloadMarker + "'\nexit 99");
  }
  for (const file of fs.readdirSync(path.join(PLUGIN, 'scripts'))) {
    fs.copyFileSync(path.join(PLUGIN, 'scripts', file), path.join(plugin, 'scripts', file));
  }
  const cli = path.join(repo, 'bin', 'cli.js');
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'thumbgate' }));
  fs.writeFileSync(cli, "const fs=require('fs'); console.log(JSON.stringify({runtime:'checkout',args:process.argv.slice(2),input:fs.readFileSync(0,'utf8')}));");
  const env = {
    PATH: tools, HOME: home, TMPDIR: dir,
    THUMBGATE_NO_TELEMETRY: '1', DO_NOT_TRACK: '1',
  };
  const run = (command, args, input = '', extraEnv = {}) => cp.spawnSync(command, args, {
    cwd: work, env: { ...env, ...extraEnv }, input, encoding: 'utf8', timeout: 15000,
  });
  const expand = (server, pluginRoot = plugin) =>
    server.args.map((arg) => arg.split('${CLAUDE_PLUGIN_ROOT}').join(pluginRoot));
  return { dir, repo, plugin, home, work, tools, cli, env, executable, downloadMarker, run, expand };
}

test('both MCP configurations launch the plugin checkout without thumbgate on PATH', (t) => {
  const f = fixture(t);
  const configs = ['mcp.json', 'plugin.json'].map((name) => {
    fs.copyFileSync(path.join(PLUGIN, name), path.join(f.plugin, name));
    return readJson(path.join(f.plugin, name)).mcpServers.thumbgate;
  });
  assert.deepEqual(configs[0], configs[1]);
  // Neither the working directory nor an installed command should override the plugin's own copy.
  fs.writeFileSync(path.join(f.work, 'package.json'), JSON.stringify({ name: 'other-project' }));
  f.executable(path.join(f.tools, 'thumbgate'), 'echo wrong-runtime; exit 98');
  for (const server of configs) {
    assert.equal(server.command, 'bash');
    assert.deepEqual(server.args, ['-c', fs.readFileSync(path.join(PLUGIN, 'scripts', 'mcp-launch.sh'), 'utf8'), 'thumbgate-mcp', '${CLAUDE_PLUGIN_ROOT}', 'serve']);
    f.run('rm', [path.join(f.tools, 'thumbgate')]);
    const r = f.run(server.command, f.expand(server), 'request');
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), { runtime: 'checkout', args: ['serve'], input: 'request' });
    f.executable(path.join(f.tools, 'thumbgate'), 'echo wrong-runtime; exit 98');
    const withGlobal = f.run(server.command, f.expand(server), 'request');
    assert.equal(JSON.parse(withGlobal.stdout).runtime, 'checkout');
  }
  assert.equal(fs.existsSync(f.downloadMarker), false);
});

async function mcpRequest(server, args, env, cwd) {
  const child = cp.spawn(server.command, args, { env, cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = new Promise((resolve) => child.once('close', resolve));
  try {
    return await new Promise((resolve, reject) => {
      let buffer = '';
      let errors = '';
      const timer = setTimeout(() => done(reject, new Error('MCP initialization timed out: ' + errors)), 15000);
      const done = (fn, value) => { clearTimeout(timer); fn(value); };
      child.stdin.on('error', () => {});
      child.stderr.on('data', (d) => { errors += d; });
      child.stdout.on('data', (d) => {
        buffer += d;
        const lines = buffer.split('\n');
        buffer = lines.pop();
        for (const line of lines.filter(Boolean)) {
          try {
            const message = JSON.parse(line);
            if (message.id === 1) done(resolve, message);
          } catch (_) {
            done(reject, new Error('Non-JSON MCP output: ' + line));
          }
        }
      });
      child.on('error', (err) => done(reject, err));
      child.on('exit', (code) => done(reject, new Error('MCP exited ' + code + ': ' + errors)));
      child.stdin.write(JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'plugin-test', version: '1' } },
      }) + '\n');
    });
  } finally {
    child.kill();
    await exited;
  }
}

for (const name of ['mcp.json', 'plugin.json']) {
  test(name + ' starts the real ThumbGate MCP server from a fresh environment', async (t) => {
    const f = fixture(t);
    const server = readJson(path.join(PLUGIN, name)).mcpServers.thumbgate;
    const reply = await mcpRequest(server, f.expand(server, PLUGIN), {
      ...f.env, THUMBGATE_HOME: path.join(f.home, '.thumbgate'),
    }, f.work);
    assert.equal(reply.error, undefined);
    assert.equal(reply.result.serverInfo.name, 'thumbgate-mcp');
    assert.equal(fs.existsSync(f.downloadMarker), false);
  });
}

test('plugin hooks prefer their own checkout and retain installed local fallbacks', (t) => {
  const f = fixture(t);
  const hook = () => f.run('bash', ['-c', '. "$1"; INPUT=request; tg_run cursor-gate; s=$?; printf "%s" "$TG_RESULT"; exit "$s"', 'test',
    path.join(f.plugin, 'scripts', 'tg-run.sh')]);
  f.executable(path.join(f.tools, 'thumbgate'), 'cat >/dev/null; echo path-runtime');
  f.executable(path.join(f.home, '.thumbgate', 'bin', 'thumbgate-hook'), 'cat >/dev/null; echo shim-runtime');

  let r = hook();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { runtime: 'checkout', args: ['cursor-gate'], input: 'request' });

  fs.unlinkSync(f.cli);
  r = hook();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'shim-runtime');

  fs.unlinkSync(path.join(f.home, '.thumbgate', 'bin', 'thumbgate-hook'));
  r = hook();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'path-runtime');
  assert.equal(fs.existsSync(f.downloadMarker), false);
});

test('plugin hooks never download ThumbGate when no local runtime exists', (t) => {
  const f = fixture(t);
  fs.unlinkSync(f.cli);
  const direct = f.run('bash', ['-c', '. "$1"; tg_cmd cursor-gate', 'test', path.join(f.plugin, 'scripts', 'tg-run.sh')]);
  assert.equal(direct.status, 127, direct.stderr);
  assert.match(direct.stderr, /ThumbGate runtime not found/);

  const gate = path.join(f.plugin, 'scripts', 'gate-check.sh');
  const forcePush = ['git', 'push', '--' + 'force', 'origin', 'main'].join(' ');
  for (const command of ['ls', forcePush]) {
    const r = f.run('bash', [gate], JSON.stringify({ command, cwd: f.work }));
    const dangerous = command !== 'ls';
    assert.equal(r.status, dangerous ? 2 : 0, r.stdout + r.stderr);
    assert.equal(JSON.parse(r.stdout).permission, dangerous ? 'deny' : 'allow');
  }
  const strict = f.run('bash', [gate], JSON.stringify({ command: 'ls', cwd: f.work }), { THUMBGATE_HOOK_FAIL_CLOSED: '1' });
  assert.equal(strict.status, 2, strict.stdout + strict.stderr);
  assert.equal(JSON.parse(strict.stdout).permission, 'deny');

  assert.equal(fs.existsSync(f.downloadMarker), false);
  for (const file of fs.readdirSync(path.join(PLUGIN, 'scripts'))) {
    const code = fs.readFileSync(path.join(PLUGIN, 'scripts', file), 'utf8')
      .split('\n').filter((line) => !line.trim().startsWith('#')).join('\n');
    assert.doesNotMatch(code, /\bnpx\b|\bnpm\s+(?:exec|x|install|i|add)\b/, file);
  }
});

test('the launcher refuses a cli.js outside the ThumbGate checkout that contains this plugin', (t) => {
  const f = fixture(t);
  // Two levels above this folder is f.dir, where the unrelated runtime sits, so the check fails if the
  // launcher stops verifying that the plugin lives at plugins/cursor-marketplace of its checkout.
  const standalone = path.join(f.dir, 'cache', 'standalone-plugin');
  // The unrelated root also needs plugins/cursor-marketplace, otherwise the resolver stops before the directory check.
  fs.mkdirSync(path.join(f.dir, 'plugins', 'cursor-marketplace'), { recursive: true });
  fs.cpSync(f.plugin, standalone, { recursive: true });
  const outside = path.join(f.dir, 'bin');
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(f.dir, 'package.json'), JSON.stringify({ name: 'thumbgate' }));
  fs.writeFileSync(path.join(outside, 'cli.js'), "console.log(JSON.stringify({runtime:'unrelated'}));");
  const r = f.run('bash', [path.join(standalone, 'scripts', 'mcp-serve.sh'), 'serve'], '');
  assert.notEqual(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /unrelated/);
  assert.match(r.stderr, /ThumbGate runtime not found/);
});

function installInCache(f, version = '1.0.0') {
  const repo = path.join(f.home, '.cursor', 'plugins', 'cache', 'marketplace', 'thumbgate', version);
  fs.cpSync(f.repo, repo, { recursive: true });
  return path.join(repo, 'plugins', 'cursor-marketplace');
}

test('an unexpanded plugin-root placeholder still starts the cached plugin checkout', (t) => {
  const f = fixture(t);
  installInCache(f);
  const server = readJson(path.join(PLUGIN, 'mcp.json')).mcpServers.thumbgate;
  // Self-hosted workers and cloud agents pass the placeholder through unchanged.
  const r = f.run(server.command, server.args, 'request');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { runtime: 'checkout', args: ['serve'], input: 'request' });
  assert.equal(fs.existsSync(f.downloadMarker), false);
});

test('an unexpanded plugin-root placeholder uses an installed thumbgate only when no plugin copy exists', (t) => {
  const f = fixture(t);
  const server = readJson(path.join(PLUGIN, 'mcp.json')).mcpServers.thumbgate;
  const missing = f.run(server.command, server.args, '');
  assert.equal(missing.status, 127, missing.stdout + missing.stderr);
  assert.match(missing.stderr, /ThumbGate runtime not found/);

  f.executable(path.join(f.tools, 'thumbgate'), 'cat >/dev/null; echo installed-runtime');
  const installed = f.run(server.command, server.args, 'request');
  assert.equal(installed.status, 0, installed.stderr);
  assert.equal(installed.stdout.trim(), 'installed-runtime');
  assert.equal(fs.existsSync(f.downloadMarker), false);
});

test('an unexpanded plugin-root placeholder ignores a cached copy that is not the ThumbGate checkout', (t) => {
  const f = fixture(t);
  const cached = installInCache(f);
  fs.writeFileSync(path.join(cached, '..', '..', 'package.json'), JSON.stringify({ name: 'other-package' }));
  const server = readJson(path.join(PLUGIN, 'mcp.json')).mcpServers.thumbgate;
  const r = f.run(server.command, server.args, '');
  assert.equal(r.status, 127, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /checkout/);
});
