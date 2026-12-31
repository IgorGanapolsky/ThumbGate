'use strict';
// 23 Dec 2026 field report: a store grew to 2.9 GB. Doctor now says so; it never deletes anything itself.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { measureStore, storeSizeNote } = require('../scripts/feedback-paths');

const CLI = path.resolve(__dirname, '..', 'bin', 'cli.js');

function fresh() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-store-size-'));
  fs.mkdirSync(path.join(dir, 'nested'));
  fs.writeFileSync(path.join(dir, 'a.jsonl'), 'x'.repeat(600));
  fs.writeFileSync(path.join(dir, 'nested', 'b.jsonl'), 'y'.repeat(600));
  return dir;
}

test('a store under the cap says nothing', () => {
  const dir = fresh();
  assert.equal(storeSizeNote(dir, { capBytes: 10_000 }), null);
  assert.deepEqual({ bytes: measureStore(dir).bytes, files: measureStore(dir).files }, { bytes: 1200, files: 2 });
});

test('a store over the cap stops early, shell-quotes --dir, names --apply, and deletes nothing', () => {
  const dir = fresh();
  const usage = measureStore(dir, { capBytes: 500 });
  assert.equal(usage.overCap, true);
  assert.equal(usage.truncated, true, 'walk stops as soon as capBytes is exceeded while more files remain');
  assert.equal(usage.files, 1);
  const note = storeSizeNote(dir, { capBytes: 1000 });
  assert.match(note, /above the .* guide/);
  assert.match(note, /Nothing is deleted automatically/);
  assert.ok(note.includes(`\`thumbgate compact --dir='${dir}'\``), note);
  assert.match(note, /`--apply`/);
  assert.doesNotMatch(note, /npx thumbgate/);
  assert.equal(fs.readdirSync(dir).length, 2, 'files are untouched');

  // Shell metacharacters in the store path are single-quoted literally so copying cannot run substitutions.
  const tricky = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-store-quote-')), "$(id)'s");
  fs.mkdirSync(tricky, { recursive: true });
  fs.writeFileSync(path.join(tricky, 'big.jsonl'), 'z'.repeat(1200));
  const trickyNote = storeSizeNote(tricky, { capBytes: 1000 });
  assert.ok(trickyNote.includes(`--dir='${tricky.replace(/'/g, "'\\''")}'`), trickyNote);
});

test('a very large store stops being walked at the file limit and still reports unknown total when under cap', () => {
  const dir = fresh();
  const usage = measureStore(dir, { capBytes: 1000, maxFiles: 1 });
  assert.equal(usage.truncated, true);
  assert.equal(usage.files, 1);
  assert.equal(usage.overCap, false);
  const note = storeSizeNote(dir, { capBytes: 10_000, maxFiles: 1 });
  assert.ok(note, 'truncated under-cap walk must still warn that total size could not be confirmed');
  assert.match(note, /could not be confirmed/);
  assert.ok(note.includes(`\`thumbgate compact --dir='${dir}'\``), note);
});

test('thumbgate doctor --json exposes storeSize alongside text output', () => {
  const dir = fresh();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-store-home-'));
  const res = spawnSync(process.execPath, [CLI, 'doctor', '--json'], {
    cwd: dir,
    env: { ...process.env, THUMBGATE_FEEDBACK_DIR: dir, THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_DOCTOR_NO_PRECISION: '1', HOME: home },
    encoding: 'utf8',
    timeout: 60000,
  });
  const parsed = JSON.parse(res.stdout);
  assert.ok(parsed.storeSize, 'doctor --json must include storeSize');
  assert.equal(parsed.storeSize.dir, dir);
  assert.ok(parsed.storeSize.bytes >= 1200, `expected >= 1200 bytes, got ${parsed.storeSize.bytes}`);
  assert.ok(parsed.storeSize.files >= 2, `expected >= 2 files, got ${parsed.storeSize.files}`);
  assert.equal(parsed.storeSize.overCap, false);
  assert.equal(parsed.storeSize.truncated, false);
  assert.equal(parsed.storeSize.note, null);
});
