'use strict';

// Hook latency proof packet (scripts/hook-latency-bench.js --receipt / --verify): figures plus checksums anyone can re-check.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { writeReceipt, verifyReceipt } = require('../scripts/hook-latency-bench');

const stat = (first, p50, p95, max) => ({ first, p50, p95, max, runs: 30 });
const REPORT = { node: 'v22.0.0', platform: 'linux-x64', floorMs: stat(40, 38, 45, 52), coldGateCheckMs: stat(210, 120, 160, 190), warmGateCheckMs: stat(30, 2, 6, 31) };

function packet() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-receipt-'));
  const receipt = writeReceipt(REPORT, dir, { runs: 30, commit: 'abc1234', now: new Date('2026-12-07T20:00:00Z') });
  return { dir, receipt };
}

test('the packet holds the exact calls, every figure with first, p50, p95 and max, and checksums', () => {
  const { dir, receipt } = packet();
  assert.deepEqual(fs.readdirSync(dir).sort(), ['SHA256SUMS.txt', 'calls.json', 'receipt.json']);
  assert.equal(receipt.figures.coldGateCheck.max, 190);
  assert.equal(receipt.figures.warmGateCheck.first, 30);
  assert.equal(receipt.commit, 'abc1234');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'calls.json'), 'utf8')).length, 3);
  assert.match(receipt.reading, /not a promise for yours/);
  assert.match(fs.readFileSync(path.join(dir, 'SHA256SUMS.txt'), 'utf8'), /^[0-9a-f]{64} {2}calls\.json\n[0-9a-f]{64} {2}receipt\.json\n$/);
});

test('verify passes on an untouched packet and names the file when a figure is edited', () => {
  const { dir } = packet();
  assert.deepEqual(verifyReceipt(dir), { ok: true, bad: [] });
  const file = path.join(dir, 'receipt.json');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('"p50": 120', '"p50": 12'));
  assert.deepEqual(verifyReceipt(dir), { ok: false, bad: ['receipt.json'] });
});

test('verify fails when a listed file is missing from the checksums or removed', () => {
  const { dir } = packet();
  fs.writeFileSync(path.join(dir, 'SHA256SUMS.txt'), fs.readFileSync(path.join(dir, 'SHA256SUMS.txt'), 'utf8').split('\n')[0] + '\n');
  assert.deepEqual(verifyReceipt(dir).bad, ['receipt.json']);
  fs.rmSync(path.join(dir, 'calls.json'));
  assert.equal(verifyReceipt(dir).ok, false);
});
