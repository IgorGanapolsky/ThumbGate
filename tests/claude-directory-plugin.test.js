'use strict';

// claude-directory-plugin.test.js — guards the slim Claude plugin directory bundle at
// claude-directory-plugin/ against every rule the directory applies to organizations that are
// not Anthropic Verified, plus the rules that apply to every organization.
//
// Unverified organizations are refused for: command hooks, local MCP servers, mods, bin/,
// package manifests and lockfiles, allowed-tools beyond Read/Grep/Glob/LS, and files that are
// not Markdown, text, JSON, YAML or a PNG/JPEG/GIF/WebP/ICO image.
// Every organization: docs and samples must not show credential environment variables such as
// a dollar-sign API_KEY.
//
// Reads files only. Never follows symlinks and never runs plugin code.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const PLUGIN = path.join(ROOT, 'claude-directory-plugin');
const MANIFEST = '.claude-plugin/plugin.json';

const TEXT_EXT = new Set(['.md', '.txt', '.json', '.yaml', '.yml']);
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico']);
const IMAGE_MAGIC = {
  '.png': (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  '.jpg': (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  '.jpeg': (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  '.gif': (b) => b.subarray(0, 4).toString('latin1') === 'GIF8',
  '.webp': (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP',
  '.ico': (b) => b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0,
};
const READ_ONLY_TOOLS = new Set(['Read', 'Grep', 'Glob', 'LS']);
const MAX_TOTAL_BYTES = 500 * 1024;
const MAX_FILE_BYTES = 256 * 1024;
const CREDENTIAL_ENV = /\$\{?[A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD)\b/;
const FORBIDDEN_NAMES = new Set([
  'package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml',
  'yarn.lock', 'bun.lock', 'bun.lockb', '.npmrc', 'bunfig.toml', 'uv.lock', 'pyproject.toml',
  'requirements.txt', '.mcp.json', 'hooks.json', 'CLAUDE.md', 'AGENTS.md', '.DS_Store', 'Thumbs.db',
  'desktop.ini',
]);
const FORBIDDEN_DIRS = new Set(['bin', 'hooks', 'scripts', 'node_modules', '.claude', 'agents', 'mods', '__MACOSX']);

function walk(dir, rel = '') {
  const out = [];
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    const r = rel ? rel + '/' + name : name;
    const st = fs.lstatSync(full);
    assert.ok(!st.isSymbolicLink(), r + ' is a symbolic link');
    if (st.isDirectory()) out.push(...walk(full, r));
    else {
      assert.ok(st.isFile(), r + ' is not a regular file');
      out.push({ rel: r, full, st });
    }
  }
  return out;
}

const files = walk(PLUGIN);
const text = (rel) => fs.readFileSync(path.join(PLUGIN, rel), 'utf8');

function frontmatter(content, rel) {
  assert.ok(content.startsWith('---\n'), rel + ' must start with ---');
  const end = content.indexOf('\n---', 4);
  assert.ok(end > 0, rel + ' must close its frontmatter');
  const fields = {};
  for (const line of content.slice(4, end).split('\n')) {
    if (!line.trim()) continue;
    const m = line.match(/^([A-Za-z][A-Za-z0-9_-]*):(?:\s+(.*))?$/);
    assert.ok(m, rel + ' frontmatter line is not plain "key: value": ' + line);
    fields[m[1]] = (m[2] || '').trim();
  }
  return fields;
}

test('plugin folder exists with a manifest, README and license', () => {
  for (const f of [MANIFEST, 'README.md', 'LICENSE']) {
    assert.ok(files.some((x) => x.rel === f), 'missing ' + f);
  }
  const words = text('README.md').replace(/\x60\x60\x60[\s\S]*?\x60\x60\x60/g, ' ').split(/\s+/).filter(Boolean);
  assert.ok(words.length >= 40, 'README must have at least 40 words outside code blocks');
});

test('every file is an allowed type, UTF-8 text or a real image, and not executable', () => {
  for (const { rel, full, st } of files) {
    const ext = path.extname(rel).toLowerCase();
    const base = path.posix.basename(rel);
    assert.equal(st.mode & 0o111, 0, rel + ' is executable');
    assert.ok(st.size < MAX_FILE_BYTES, rel + ' is ' + st.size + ' bytes (limit 256 KiB)');
    const buf = fs.readFileSync(full);
    if (IMAGE_EXT.has(ext)) {
      assert.ok(IMAGE_MAGIC[ext](buf), rel + ' is not a valid ' + ext + ' image');
      continue;
    }
    const licenseOrReadme = /^(LICENSE|README)(\.[A-Za-z]+)?$/.test(base);
    assert.ok(TEXT_EXT.has(ext) || licenseOrReadme, rel + ' is outside the allowed file types');
    assert.ok(!buf.includes(0), rel + ' contains a NUL byte');
    assert.doesNotThrow(() => new TextDecoder('utf-8', { fatal: true }).decode(buf), rel + ' is not UTF-8');
    assert.ok(!buf.subarray(0, 2).equals(Buffer.from('#!')), rel + ' starts with #!');
  }
});

test('bundle stays well under the 500 KiB ceiling and holds few files', () => {
  const total = files.reduce((s, f) => s + f.st.size, 0);
  assert.ok(total < MAX_TOTAL_BYTES, 'bundle is ' + total + ' bytes');
  assert.ok(files.length <= 64, 'bundle has ' + files.length + ' files');
});

test('no package manifests, bin/, hooks, MCP config, CLAUDE.md/AGENTS.md or .claude folders', () => {
  for (const { rel } of files) {
    const parts = rel.split('/');
    const base = parts[parts.length - 1];
    assert.ok(!FORBIDDEN_NAMES.has(base), rel + ' is not allowed in an unverified-organization plugin');
    assert.ok(!base.startsWith('.env'), rel + ' is an env file');
    for (const d of parts.slice(0, -1)) {
      assert.ok(!FORBIDDEN_DIRS.has(d), rel + ' sits in a disallowed folder ' + d + '/');
    }
  }
});

test('only skills, commands, README, LICENSE and the manifest folder are present', () => {
  for (const { rel } of files) {
    assert.match(
      rel,
      /^(?:\.claude-plugin\/(?:plugin\.json|icon\.png)|README\.md|LICENSE|skills\/[a-z0-9-]+\/(?:SKILL\.md|references\/[A-Za-z0-9._-]+\.md)|commands\/[a-z0-9-]+\.md)$/,
      'unexpected bundle file ' + rel,
    );
  }
});

test('manifest is valid JSON, uses the existing thumbgate name, and declares nothing that runs code', () => {
  const m = JSON.parse(text(MANIFEST));
  assert.equal(m.name, 'thumbgate');
  assert.match(m.name, /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/);
  for (const k of ['description', 'author', 'version', 'license']) assert.ok(m[k], 'manifest lacks ' + k);
  assert.match(m.version, /^\d+\.\d+\.\d+$/);
  for (const k of ['hooks', 'mcpServers', 'lspServers', 'modules', 'settings', 'userConfig', 'dependencies', 'agents']) {
    assert.ok(!Object.hasOwn(m, k), 'manifest declares ' + k);
  }
  const allowed = new Set(['name', 'displayName', 'description', 'version', 'author', 'homepage', 'repository', 'license',
    'privacyPolicyUrl', 'termsOfServiceUrl', 'supportUrl', 'documentationUrl', 'keywords', 'icon', 'skills', 'commands']);
  for (const k of Object.keys(m)) assert.ok(allowed.has(k), 'unexpected manifest field ' + k);
  for (const k of ['skills', 'commands']) {
    if (m[k]) assert.ok(!String(m[k]).includes('..'), k + ' path climbs out of the plugin');
  }
  if (m.icon) assert.ok(files.some((f) => f.rel === m.icon.replace(/^\.\//, '')), 'icon file missing');
});

const componentFiles = files.filter((f) => /^skills\/[^/]+\/SKILL\.md$/.test(f.rel) || /^commands\/[^/]+\.md$/.test(f.rel));

test('plugin ships at least three skills and three commands', () => {
  assert.ok(componentFiles.filter((f) => f.rel.startsWith('skills/')).length >= 3);
  assert.ok(componentFiles.filter((f) => f.rel.startsWith('commands/')).length >= 3);
});

for (const { rel } of componentFiles) {
  test(rel + ' has plain frontmatter and allowed-tools within Read, Grep, Glob, LS', () => {
    const fields = frontmatter(text(rel), rel);
    assert.ok(fields.description && !/^\[/.test(fields.description), rel + ' needs a text description');
    if (rel.startsWith('skills/')) {
      assert.equal(fields.name, rel.split('/')[1], rel + ' name must match its folder');
    }
    assert.ok(fields['allowed-tools'], rel + ' must declare allowed-tools');
    const tools = fields['allowed-tools'].split(',').map((s) => s.trim()).filter(Boolean);
    assert.ok(tools.length > 0);
    for (const tool of tools) assert.ok(READ_ONLY_TOOLS.has(tool), rel + ' pre-approves ' + tool);
    assert.ok(!Object.hasOwn(fields, 'hooks'), rel + ' declares skill hooks');
  });
}

test('no credential environment variable names, inline shell, or plugin-root variables anywhere', () => {
  for (const { rel } of files) {
    if (!/\.(?:md|txt|json|ya?ml)$/.test(rel) && !/^(?:LICENSE|README)$/.test(rel)) continue;
    const s = text(rel);
    const m = s.match(CREDENTIAL_ENV);
    assert.ok(!m, rel + ' shows credential variable ' + (m && m[0]));
    assert.ok(!/!\x60/.test(s), rel + ' uses inline shell expansion');
    assert.ok(!/\$\{CLAUDE_PLUGIN_ROOT\}|\$\{CLAUDE_PROJECT_DIR\}/.test(s), rel + ' references a plugin path variable');
  }
});

test('the bundle is honest that it reviews and does not block, and gives the install line for live enforcement', () => {
  const readme = text('README.md');
  assert.match(readme, /curl -fsSL https:\/\/thumbgate\.ai\/install\.sh \| sh/);
  assert.match(readme, /do not stop a tool call/i);
});

test('the slim plugin is excluded from the npm package', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  for (const entry of pkg.files || []) {
    if (entry.startsWith('!')) continue;
    assert.ok(!/^\*?\*?\/?$/.test(entry) && !entry.startsWith('claude-directory-plugin'), 'package.json files ships ' + entry);
  }
});
