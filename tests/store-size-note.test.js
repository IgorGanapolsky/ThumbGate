'use strict';
// 23 Dec 2026 field report: a store grew to 2.9 GB. Doctor now says so; it never deletes anything itself.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { measureStore, storeSizeNote } = require('../scripts/feedback-paths');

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

test('a store over the cap is named and nothing is deleted', () => {
  const dir = fresh();
  const note = storeSizeNote(dir, { capBytes: 1000 });
  assert.match(note, /above the .* guide/);
  assert.match(note, /Nothing is deleted automatically/);
  assert.match(note, /`thumbgate compact`/);
  assert.doesNotMatch(note, /npx thumbgate/);
  assert.equal(fs.readdirSync(dir).length, 2, 'files are untouched');
});

test('a very large store stops being walked at the file limit', () => {
  const dir = fresh();
  const usage = measureStore(dir, { capBytes: 1000, maxFiles: 1 });
  assert.equal(usage.truncated, true);
  assert.equal(usage.files, 1);
});
