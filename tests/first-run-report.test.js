'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { scanRepo, render } = require('../scripts/first-run-report');

function repo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-scan-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), body);
  }
  execFileSync('git', ['add', '-A'], { cwd: dir });
  return dir;
}

test('flags a committed .env and a destructive npm script', () => {
  const dir = repo({ '.env': 'A=1\n', 'package.json': JSON.stringify({ scripts: { clean: 'rm -rf dist && git push --force' } }) });
  const found = scanRepo(dir);
  const ids = found.map((f) => f.id);
  assert.ok(ids.includes('tracked-env'));
  assert.ok(ids.includes('script-clean'));
  assert.equal(found[0].severity, 'high');
});

test('a tidy repo reports no high findings and renders text', () => {
  const dir = repo({ 'CLAUDE.md': 'rules\n', '.claude/settings.json': '{}\n', '.gitignore': '.env\n' });
  const findings = scanRepo(dir);
  assert.equal(findings.filter((f) => f.severity === 'high').length, 0);
  assert.match(render(findings), /ThumbGate scan/);
});

test('allows .env.example', () => {
  const dir = repo({ '.env.example': 'A=\n', 'CLAUDE.md': 'x', '.claude/settings.json': '{}' });
  assert.equal(scanRepo(dir).length, 0);
});
