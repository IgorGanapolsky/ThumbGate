'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { recordAuditEvent, verifyAuditChain } = require('../scripts/audit-trail');

const CLI = path.join(__dirname, '..', 'bin', 'cli.js');

function freshLog(count = 5) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-audit-chain-'));
  for (let i = 0; i < count; i += 1) {
    recordAuditEvent({ feedbackDir: dir, toolName: 'Bash', toolInput: { command: `echo ${i}` }, decision: i % 2 ? 'deny' : 'allow', gateId: 'g' });
  }
  return { dir, file: path.join(dir, 'audit-trail.jsonl') };
}

function rewrite(file, fn) {
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  fs.writeFileSync(file, `${fn(lines).join('\n')}\n`);
}

function cli(file) {
  return spawnSync(process.execPath, [CLI, 'audit-verify', '--file', file], { encoding: 'utf8', env: { ...process.env, THUMBGATE_NO_TELEMETRY: '1' } });
}

test('new audit lines carry prevHash and entryHash and verify clean', () => {
  const { file } = freshLog();
  const rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(rows[0].prevHash, null);
  assert.equal(rows[1].prevHash, rows[0].entryHash);
  const r = verifyAuditChain(file);
  assert.equal(r.ok, true);
  assert.equal(r.chained, 5);
  assert.equal(cli(file).status, 0);
});

test('an edited line fails verification', () => {
  const { file } = freshLog();
  rewrite(file, (lines) => { const r = JSON.parse(lines[2]); r.decision = 'allow'; r.gateId = 'forged'; lines[2] = JSON.stringify(r); return lines; });
  const r = verifyAuditChain(file);
  assert.equal(r.ok, false);
  assert.match(r.errors[0].reason, /edited/);
  assert.equal(cli(file).status, 1);
});

test('a deleted middle line fails verification', () => {
  const { file } = freshLog();
  rewrite(file, (lines) => lines.filter((_, i) => i !== 2));
  assert.equal(verifyAuditChain(file).ok, false);
  assert.equal(cli(file).status, 1);
});

test('reordered lines fail verification', () => {
  const { file } = freshLog();
  rewrite(file, (lines) => { [lines[1], lines[3]] = [lines[3], lines[1]]; return lines; });
  assert.equal(verifyAuditChain(file).ok, false);
  assert.equal(cli(file).status, 1);
});

test('an unchained line after the chain started fails; legacy lines before it are skipped', () => {
  const { file } = freshLog(3);
  rewrite(file, (lines) => [...lines, JSON.stringify({ id: 'x', decision: 'allow' })]);
  assert.equal(verifyAuditChain(file).ok, false);
  const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-audit-legacy-'));
  const legacy = path.join(legacyDir, 'audit-trail.jsonl');
  fs.writeFileSync(legacy, `${JSON.stringify({ id: 'old1', decision: 'allow' })}\n${JSON.stringify({ id: 'old2', decision: 'deny' })}\n`);
  recordAuditEvent({ feedbackDir: legacyDir, toolName: 'Bash', toolInput: { command: 'ls' } });
  const r = verifyAuditChain(legacy);
  assert.equal(r.ok, true);
  assert.equal(r.legacy, 2);
  assert.equal(r.chained, 1);
});

test('documented limits: tail truncation and a full re-chained rewrite are NOT detected', () => {
  const { file } = freshLog();
  rewrite(file, (lines) => lines.slice(0, 3));
  assert.equal(verifyAuditChain(file).ok, true, 'truncating the end of the file is not detected');
  assert.match(cli(file).stdout, /Not detected: truncating the end/);
});

test('a record larger than the tail window keeps the chain connected', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-audit-big-'));
  recordAuditEvent({ feedbackDir: dir, toolName: 'Bash', toolInput: { nested: { blob: 'x'.repeat(300000) } } });
  recordAuditEvent({ feedbackDir: dir, toolName: 'Bash', toolInput: { command: 'ls' } });
  const r = verifyAuditChain(path.join(dir, 'audit-trail.jsonl'));
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.equal(r.chained, 2);
});

test('an unserializable tool input is still recorded and chained', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-audit-bigint-'));
  recordAuditEvent({ feedbackDir: dir, toolName: 'Bash', toolInput: { n: BigInt(1) } });
  recordAuditEvent({ feedbackDir: dir, toolName: 'Bash', toolInput: { command: 'ls' } });
  const file = path.join(dir, 'audit-trail.jsonl');
  const first = JSON.parse(fs.readFileSync(file, 'utf8').split('\n')[0]);
  assert.equal(first.toolInput._unserializable, true);
  assert.equal(verifyAuditChain(file).ok, true);
});

test('a fresh lock held by another writer delays the append instead of racing it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-audit-lock-'));
  const file = path.join(dir, 'audit-trail.jsonl');
  recordAuditEvent({ feedbackDir: dir, toolName: 'Bash', toolInput: { command: 'a' } });
  fs.writeFileSync(`${file}.lock`, '');
  setTimeout(() => { try { fs.unlinkSync(`${file}.lock`); } catch { /* gone */ } }, 300);
  const t0 = Date.now();
  recordAuditEvent({ feedbackDir: dir, toolName: 'Bash', toolInput: { command: 'b' } });
  assert.ok(Date.now() - t0 >= 250, 'waited for the lock');
  assert.equal(verifyAuditChain(file).ok, true);
});

test('audit rows carry the ThumbGate version and the declared model, and audit-export prints them as JSON lines', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-audit-model-'));
  recordAuditEvent({ feedbackDir: dir, toolName: 'Bash', toolInput: { command: 'echo a' }, decision: 'deny', gateId: 'g', message: 'why', model: 'claude-test-model' });
  const file = path.join(dir, 'audit-trail.jsonl');
  const row = JSON.parse(fs.readFileSync(file, 'utf8').trim());
  assert.equal(row.model, 'claude-test-model');
  assert.equal(row.thumbgateVersion, require('../package.json').version);
  const env = { ...process.env, THUMBGATE_NO_TELEMETRY: '1' };
  delete env.THUMBGATE_AGENT_MODEL; delete env.ANTHROPIC_MODEL;
  recordAuditEvent({ feedbackDir: dir, toolName: 'Bash', toolInput: { command: 'echo b' }, decision: 'allow', gateId: 'g' });
  const out = spawnSync(process.execPath, [CLI, 'audit-export', '--file', file], { encoding: 'utf8', env });
  assert.equal(out.status, 0);
  const lines = out.stdout.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].verdict, 'deny');
  assert.equal(lines[0].reason, 'why');
  assert.ok(lines[0].entryHash);
});
