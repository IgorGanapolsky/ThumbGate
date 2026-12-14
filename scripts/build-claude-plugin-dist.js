#!/usr/bin/env node
'use strict';

/**
 * Build the tree that `claude plugin install thumbgate@thumbgate-marketplace` installs.
 *
 * Why a separate tree: Claude Code installs a plugin's npm packages only when the plugin's package.json has no
 * `overrides` (we keep ours, they are security pins) and only from a lockfile of registry packages, without running
 * install scripts. Installing from the repository root therefore printed "The packages it lists were not installed,
 * because its package.json sets overrides" and installed nothing. The tree built here is what `npm pack` would ship
 * (the same file list, so nothing new can leak in), with a plugin-only package.json: pure-JavaScript runtime
 * dependencies at the root package's own versions, no `overrides`, no scripts. A lockfile is generated next to it.
 *
 * Design: docs/designs/2026-12-12-claude-plugin-dist-branch.md
 * Usage:  node scripts/build-claude-plugin-dist.js <outDir> [--no-lock]
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');

// Pure JavaScript only: install scripts do not run during the plugin install, so native modules would arrive
// without a binary. better-sqlite3, lancedb, apache-arrow, playwright-core and the protobuf packages stay out.
const PLUGIN_DEPENDENCIES = ['@anthropic-ai/sdk', 'dotenv', 'js-yaml', 'stripe'];

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** The files `npm pack` would put in the package, relative to the repository root. */
function packedFiles(root = ROOT) {
  const res = spawnSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (res.status !== 0) throw new Error(`npm pack --dry-run failed: ${(res.stderr || '').trim().slice(0, 400)}`);
  const parsed = JSON.parse(res.stdout);
  return parsed[0].files.map((f) => f.path);
}

/** Plugin package.json: same name and version as the root package, only the plugin's own dependencies. */
function pluginPackageJson(rootPkg, deps = PLUGIN_DEPENDENCIES) {
  const dependencies = {};
  for (const name of deps) {
    const spec = rootPkg.dependencies && rootPkg.dependencies[name];
    if (!spec) throw new Error(`root package.json has no dependency "${name}" to carry into the plugin`);
    dependencies[name] = spec;
  }
  return {
    name: rootPkg.name,
    version: rootPkg.version,
    description: rootPkg.description,
    license: rootPkg.license,
    homepage: rootPkg.homepage,
    repository: rootPkg.repository,
    bin: rootPkg.bin,
    engines: rootPkg.engines,
    dependencies,
  };
}

function build(outDir, { lock = true, root = ROOT } = {}) {
  const rootPkg = readJson(path.join(root, 'package.json'));
  const files = packedFiles(root).filter((f) => f !== 'package.json');
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  for (const rel of files) {
    const from = path.join(root, rel);
    if (!fs.existsSync(from)) continue;
    const to = path.join(outDir, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
  }
  const pkg = pluginPackageJson(rootPkg);
  fs.writeFileSync(path.join(outDir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
  if (lock) {
    const res = spawnSync('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: outDir, encoding: 'utf8' });
    if (res.status !== 0) throw new Error(`npm install --package-lock-only failed: ${(res.stderr || '').trim().slice(0, 400)}`);
  }
  return { outDir, files: files.length, version: pkg.version, dependencies: Object.keys(pkg.dependencies) };
}

module.exports = { build, packedFiles, pluginPackageJson, PLUGIN_DEPENDENCIES };

if (require.main === module) {
  const args = process.argv.slice(2);
  const outDir = args.find((a) => !a.startsWith('--'));
  if (!outDir) {
    console.error('usage: node scripts/build-claude-plugin-dist.js <outDir> [--no-lock]');
    process.exit(2);
  }
  const result = build(path.resolve(outDir), { lock: !args.includes('--no-lock') });
  console.log(`claude plugin dist ${result.version}: ${result.files} files, dependencies ${result.dependencies.join(', ')} -> ${result.outDir}`);
}
