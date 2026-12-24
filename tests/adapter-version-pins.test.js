'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SCAN_DIRS = ['adapters', 'plugins', '.claude-plugin', '.cursor-plugin'];
const SCAN_EXT = new Set(['.json', '.toml', '.yaml', '.yml', '.md', '.sh', '.kt', '.py', '.js', '.tsx', '.ts']);

test('adapter and plugin setup uses local commands without runtime downloads', () => {
  const unsafe = [];
  let localConfigs = 0;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && entry.name !== 'node_modules') walk(full);
      if (!entry.isFile() || !SCAN_EXT.has(path.extname(entry.name))) continue;
      const text = fs.readFileSync(full, 'utf8');
      if (/\b(?:npx|npm\s+(?:install|exec)|registry\.npmjs\.org|thumbgate@(?:latest|\d+\.\d+\.\d+))\b/.test(text)) {
        unsafe.push(path.relative(ROOT, full));
      }
      if (/\.(json|toml)$/.test(entry.name) && /"?command"?\s*[:=]\s*\[?\s*"thumbgate"/.test(text)) {
        localConfigs++;
      }
    }
  };
  for (const dir of SCAN_DIRS) walk(path.join(ROOT, dir));
  assert.ok(localConfigs >= 10, 'expected at least ten local startup configurations');
  assert.deepEqual(unsafe, [], 'use the local ThumbGate runtime in setup examples');
});
