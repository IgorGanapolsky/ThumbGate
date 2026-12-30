'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { cli, loadBudget, measurePackage, MAX_RECEIPT_FILES, MAX_RECEIPT_BYTES } = require('./helpers/package-budget');

function makeDir(base, receipts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg-budget-'));
  fs.mkdirSync(path.join(dir, 'receipts'));
  fs.writeFileSync(path.join(dir, 'base.json'), JSON.stringify(base));
  for (const [name, body] of Object.entries(receipts)) {
    fs.writeFileSync(path.join(dir, 'receipts', name), JSON.stringify(body));
  }
  return dir;
}
const BASE = { files: 100, unpackedBytes: 1000000 };
const reason = 'adds scripts/example.js required by the server';

test('budget is the base plus every receipt, so two PRs add up without touching one line', () => {
  const dir = makeDir(BASE, {
    'a.json': { files: 1, bytes: 5000, reason },
    'b.json': { files: 2, bytes: 7000, reason },
  });
  const budget = loadBudget(dir);
  assert.equal(budget.files, 103);
  assert.equal(budget.bytes, 1012000);
  assert.equal(budget.receipts.length, 2);
});

test('with no receipts the budget is exactly the base (growth without a receipt fails)', () => {
  const budget = loadBudget(makeDir(BASE));
  assert.deepEqual([budget.files, budget.bytes], [100, 1000000]);
});

test('a receipt can shrink the budget when files were removed', () => {
  const budget = loadBudget(makeDir(BASE, { 'a.json': { files: -3, bytes: -9000, reason } }));
  assert.deepEqual([budget.files, budget.bytes], [97, 991000]);
});

test('a receipt that moves the budget by more than the cap is rejected', () => {
  assert.throws(() => loadBudget(makeDir(BASE, { 'a.json': { files: MAX_RECEIPT_FILES + 1, bytes: 1, reason } })), /at most/);
  assert.throws(() => loadBudget(makeDir(BASE, { 'a.json': { files: 1, bytes: MAX_RECEIPT_BYTES + 1, reason } })), /at most/);
  // exactly at the cap is allowed
  assert.equal(loadBudget(makeDir(BASE, { 'a.json': { files: MAX_RECEIPT_FILES, bytes: MAX_RECEIPT_BYTES, reason } })).files, 100 + MAX_RECEIPT_FILES);
});

test('a receipt without a real reason or with non-integer numbers is rejected', () => {
  assert.throws(() => loadBudget(makeDir(BASE, { 'a.json': { files: 1, bytes: 1, reason: 'more' } })), /reason/);
  assert.throws(() => loadBudget(makeDir(BASE, { 'a.json': { files: 1.5, bytes: 1, reason } })), /integer/);
  assert.throws(() => loadBudget(makeDir(BASE, { 'a.json': { files: 1, bytes: '10', reason } })), /integer/);
});

test('a broken base is rejected and non-json files in receipts are ignored', () => {
  assert.throws(() => loadBudget(makeDir({ files: 0, unpackedBytes: 5 })), /files/);
  const dir = makeDir(BASE);
  fs.writeFileSync(path.join(dir, 'receipts', '.gitkeep'), '');
  assert.equal(loadBudget(dir).files, 100);
});

test('the checked-in budget loads and every checked-in receipt is valid', () => {
  const budget = loadBudget();
  assert.ok(Number.isInteger(budget.files) && budget.files > 0);
  assert.ok(Number.isInteger(budget.bytes) && budget.bytes > 0);
});

test('a receipt cannot rename itself: the file name stays the file system name', () => {
  const dir = makeDir(BASE, { 'a.json': { files: 1, bytes: 5, reason, name: '../../../outside.txt' } });
  assert.deepEqual(loadBudget(dir).receipts.map((r) => r.name), ['a.json']);
});

test('a receipt that a fold already counted is ignored even if its file was not deleted', () => {
  const dir = makeDir({ ...BASE, foldedReceipts: ['a.json'] }, {
    'a.json': { files: -3, bytes: -9000, reason },
    'b.json': { files: 1, bytes: 5000, reason },
  });
  const budget = loadBudget(dir);
  assert.deepEqual(budget.receipts.map((r) => r.name), ['b.json']);
  assert.equal(budget.files, 101);
  assert.equal(budget.bytes, 1005000);
});

test('a fold retry after a failed deletion keeps the earlier folded name and removes its file', () => {
  const dir = makeDir({ ...BASE, foldedReceipts: ['a.json'] }, {
    'a.json': { files: 1, bytes: 5000, reason },
    'b.json': { files: 1, bytes: 7000, reason },
  });
  const log = console.log;
  console.log = () => {};
  try { assert.equal(cli(['fold'], dir), 0); } finally { console.log = log; }
  const base = JSON.parse(fs.readFileSync(path.join(dir, 'base.json'), 'utf8'));
  assert.deepEqual([...base.foldedReceipts].sort(), ['a.json', 'b.json']);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'receipts')), []);
  assert.equal(loadBudget(dir).receipts.length, 0);
  const measured = measurePackage();
  assert.equal(base.files, measured.files);
  assert.equal(base.unpackedBytes, measured.bytes);
});
