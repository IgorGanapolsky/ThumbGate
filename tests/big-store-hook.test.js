'use strict';
// Field report, 8 Dec 2026 (1,310 cursor-mcp-budget timeouts in 3 days on a Mac whose ~/.thumbgate had grown to 11 GB):
// the per-call hook must never read a growing log whole. With every store file at 20 MB, one gate-check call may not
// read any file in the store in full (readFileSync of more than 4 MB) or pull in a window over 16 MB. Raising the
// timeout would only hide the growth; this keeps the cost flat as the store grows.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const CLI = path.join(__dirname, '..', 'bin', 'cli.js');
const STORE_FILES = ['memory-log.jsonl', 'feedback-log.jsonl', 'diagnostic-log.jsonl', 'audit-trail.jsonl', 'decision-journal.jsonl', 'recent-commands.jsonl', 'lesson-injections.jsonl', 'gate-events-log.jsonl', 'rejection-ledger.jsonl', 'observed-agents.jsonl', 'agent-registry.jsonl', 'blocks.log', 'hook-timing.jsonl', 'scorecard-history.jsonl'];
const EXTRA_FILES = ['agent-activity.jsonl', 'session-log.jsonl', 'prevention-rules.jsonl', 'gate-audit.jsonl', 'context-log.jsonl'];
const LINE = `${JSON.stringify({ id: 'x', timestamp: '2026-12-01T00:00:00Z', signal: 'negative', context: 'c'.repeat(200), tags: ['a'], reviewOrigin: 'human', decision: 'allow', gate: 'g' })}\n`;

function fill(file, mb) {
  const chunk = LINE.repeat(2000);
  const fd = fs.openSync(file, 'w');
  for (let i = 0; i < Math.ceil((mb * 1024 * 1024) / chunk.length); i += 1) fs.writeSync(fd, chunk);
  fs.closeSync(fd);
}

test('one hook call reads no store file in full and no window over 16 MiB, however big the store is', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-bigstore-'));
  const store = path.join(dir, '.thumbgate');
  fs.mkdirSync(store);
  for (const name of STORE_FILES) fill(path.join(store, name), 20);
  // Any other log the product writes is covered too: a file of every name the scripts append to.
  for (const name of EXTRA_FILES) fill(path.join(store, name), 20);
  const reads = path.join(dir, 'reads.txt');
  const preload = path.join(dir, 'preload.js');
  fs.writeFileSync(preload, `
    const fs = require('fs');
    const log = (what) => { try { fs.appendFileSync(${JSON.stringify(reads)}, what + '\\n'); } catch (e) {} };
    const readFileSync = fs.readFileSync;
    fs.readFileSync = function (p, ...rest) {
      try { if (typeof p === 'string' && fs.statSync(p).size > 4 * 1024 * 1024) log('readFileSync ' + p + ' ' + new Error().stack.split('\\n').slice(2, 6).join(' <- ')); } catch (e) {}
      return readFileSync.call(this, p, ...rest);
    };
    const promisesRead = fs.promises.readFile;
    fs.promises.readFile = async function (p, ...rest) {
      try { if (typeof p === 'string' && p.includes('.thumbgate') && fs.statSync(p).size > 4 * 1024 * 1024) log('promises.readFile ' + p); } catch (e) {}
      return promisesRead.call(this, p, ...rest);
    };
    const readFileCb = fs.readFile;
    fs.readFile = function (p, ...rest) {
      try { if (typeof p === 'string' && p.includes('.thumbgate') && fs.statSync(p).size > 4 * 1024 * 1024) log('readFile ' + p); } catch (e) {}
      return readFileCb.call(this, p, ...rest);
    };
    const readSync = fs.readSync;
    fs.readSync = function (fd, buffer, ...rest) {
      if (buffer && buffer.length > 16 * 1024 * 1024) log('readSync window ' + buffer.length + ' ' + new Error().stack.split('\\n').slice(2, 5).join(' <- '));
      return readSync.call(this, fd, buffer, ...rest);
    };
  `);
  const env = { ...process.env, HOME: dir, THUMBGATE_FEEDBACK_DIR: store, THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_DISABLE_UPDATE_CHECK: '1', THUMBGATE_NO_RATE_LIMIT: '1', NODE_OPTIONS: `--require ${preload}` };
  for (const command of ['node build.js --prod', 'git status --short']) {
    const t0 = Date.now();
    const r = spawnSync(process.execPath, [CLI, 'gate-check'], { env, cwd: dir, input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: dir, session_id: 'big' }), encoding: 'utf8', timeout: 120000 });
    if (process.env.BIGSTORE_TIMING) console.log(`gate-check ${command}: ${Date.now() - t0} ms`);
    assert.equal(r.status, 0, r.stderr);
  }
  const seen = fs.existsSync(reads) ? fs.readFileSync(reads, 'utf8').trim() : '';
  assert.equal(seen, '', `a hook call read a growing log whole:\n${seen}`);
});

test('tailLines returns whole lines from the end and never reads past maxBytes', () => {
  const { tailLines } = require('../scripts/tail-lines');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-tail-')), 'log.jsonl');
  fs.writeFileSync(file, Array.from({ length: 1000 }, (_, i) => JSON.stringify({ i })).join('\n') + '\n');
  const lines = tailLines(file, { maxBytes: 200 });
  assert.ok(lines.length > 5 && lines.length < 30);
  assert.deepEqual(JSON.parse(lines[lines.length - 1]), { i: 999 });
  for (const line of lines) assert.doesNotThrow(() => JSON.parse(line), 'a cut line is dropped');
  assert.deepEqual(tailLines(path.join(path.dirname(file), 'missing')), []);
  assert.equal(tailLines(file, { maxBytes: 1 << 20 }).length, 1000, 'a file smaller than the window is returned whole');
  // A window that starts exactly on a line boundary keeps its first line.
  const lineLen = JSON.stringify({ i: 500 }).length + 1;
  const exact = tailLines(file, { maxBytes: lineLen * 3 + 1 });
  assert.equal(exact.length, 3, 'three whole lines of equal size');
});

// matchGate: the `when` clause is checked before the executable is hashed, with the same verdict as before.
test('matchGate hashes the executable only when the gate would apply, and still matches when it does', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const crypto = require('node:crypto');
  const engine = require('../scripts/gates-engine');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-exe-'));
  const exe = path.join(dir, 'fake-tool');
  fs.writeFileSync(exe, '#!/bin/sh\necho hi\n', { mode: 0o755 });
  const hash = crypto.createHash('sha256').update(fs.readFileSync(exe)).digest('hex');
  const gate = { id: 'exe-test', pattern: 'fake-tool', executable_hash: hash, action: 'block', when: { constraints: { THUMBGATE_DELEGATION_MODE: true } } };
  const input = { command: `${exe} --go` };
  const reads = [];
  const original = fs.readFileSync;
  fs.readFileSync = function patched(file, ...rest) { if (String(file) === exe) reads.push(file); return original.call(this, file, ...rest); };
  try {
    const off = engine.matchGate(gate, 'Bash', input, { constraints: {} });
    assert.equal(off.matched, false);
    assert.equal(reads.length, 0, 'binary must not be read when the when-clause is false');
    const on = engine.matchGate(gate, 'Bash', input, { constraints: { THUMBGATE_DELEGATION_MODE: { value: true } } });
    assert.equal(on.matched, true, 'a matching hash with the when-clause true still matches');
    assert.equal(reads.length, 1);
    const noConstraints = engine.matchGate(gate, 'Bash', input, {});
    assert.equal(noConstraints.matched, true, 'callers that pass no constraints keep the old behaviour');
  } finally {
    fs.readFileSync = original;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('tailLines: a last line longer than the window yields nothing rather than a cut line', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { tailLines } = require('../scripts/tail-lines');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-tail-'));
  const file = path.join(dir, 'log.jsonl');
  fs.writeFileSync(file, `{"a":1}\n${'x'.repeat(5000)}\n`);
  assert.deepEqual(tailLines(file, { maxBytes: 1000 }), []);
  assert.equal(tailLines(file, { maxBytes: 10000 }).length, 2);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('THUMBGATE_POLICY_TRAIN_MB widens both bytes and entries, also for the small hook-path window', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-train-'));
  const script = `
    const ip = require(${JSON.stringify(path.join(__dirname, '..', 'scripts', 'intervention-policy.js'))});
    const fs = require('fs'); const path = require('path');
    const dir = process.argv[1];
    const row = JSON.stringify({ id: 'x', timestamp: '2026-12-01T00:00:00Z', signal: 'negative', context: 'ctx', tags: ['t'], reviewOrigin: 'human' }) + '\\n';
    fs.writeFileSync(path.join(dir, 'feedback-log.jsonl'), row.repeat(30000));
    const { model } = ip.trainAndPersistInterventionPolicy(dir, { maxBytes: 2 * 1024 * 1024, maxEntries: 5000 });
    console.log(JSON.stringify(model.sourceCounts));
  `;
  const run = (env) => spawnSync(process.execPath, ['-e', script, dir], { env: { ...process.env, ...env }, encoding: 'utf8' }).stdout;
  const small = run({ THUMBGATE_POLICY_TRAIN_MB: '' });
  const wide = run({ THUMBGATE_POLICY_TRAIN_MB: '64' });
  assert.notEqual(small, wide, 'the knob changes what the hook-path retrain reads');
  fs.rmSync(dir, { recursive: true, force: true });
});
