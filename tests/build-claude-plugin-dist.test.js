'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { build, pluginPackageJson, PLUGIN_DEPENDENCIES } = require('../scripts/build-claude-plugin-dist');

const ROOT = path.join(__dirname, '..');
const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

test('plugin package.json has no overrides, no scripts and only the plugin dependencies at the root versions', () => {
  const pkg = pluginPackageJson(rootPkg);
  assert.equal(pkg.overrides, undefined, 'overrides make Claude Code skip the plugin install');
  assert.equal(pkg.scripts, undefined, 'install scripts never run in a plugin install');
  assert.equal(pkg.version, rootPkg.version);
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), [...PLUGIN_DEPENDENCIES].sort());
  for (const [name, spec] of Object.entries(pkg.dependencies)) assert.equal(spec, rootPkg.dependencies[name], name);
});

test('native and heavy packages stay out of the plugin install', () => {
  for (const heavy of ['better-sqlite3', '@lancedb/lancedb', 'apache-arrow', 'playwright-core', 'protobufjs', '@google/genai']) {
    assert.ok(!PLUGIN_DEPENDENCIES.includes(heavy), heavy);
  }
});

test('reject a different or unversioned product', () => {
  assert.throws(() => pluginPackageJson({ name: 'x', version: '1.0.0', dependencies: {} }), /versioned ThumbGate/);
});

test('the built tree has the plugin manifest, hooks and the CLI the hooks call, at the package version', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-plugin-dist-'));
  try {
    const result = build(out);
    assert.ok(result.files > 100);
    const pkg = JSON.parse(fs.readFileSync(path.join(out, 'package.json'), 'utf8'));
    assert.deepEqual(pkg.dependencies, {});
    assert.equal(pkg.private,true);
    assert.equal(pkg.thumbgatePortable,1);
    assert.ok(!fs.existsSync(path.join(out,'package-lock.json')));
    assert.equal(pkg.overrides, undefined);
    const plugin = JSON.parse(fs.readFileSync(path.join(out, '.claude-plugin', 'plugin.json'), 'utf8'));
    assert.equal(plugin.version, pkg.version);
    const hooks = fs.readFileSync(path.join(out, 'hooks', 'hooks.json'), 'utf8');
    for (const m of hooks.matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}\/([^"]+)/g)) {
      assert.ok(fs.existsSync(path.join(out, m[1])), `hook target ${m[1]} is in the tree`);
    }
    assert.ok(!fs.existsSync(path.join(out, 'tests')), 'tests are not part of the plugin');
    assert.ok(!fs.existsSync(path.join(out, '.github')), 'workflows are not part of the plugin');
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});
