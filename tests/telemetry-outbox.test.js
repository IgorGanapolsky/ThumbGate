'use strict';

// Growth scorecard, 30 Nov 2026: the install funnel read 0 upgrade prompts shown. The ping is sent by a
// detached child after the hook exits; if that child never finishes, the ping was gone. Each detached
// ping is now written to an outbox first, deleted only after a 2xx, and retried by the next run.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-outbox-'));
process.env.THUMBGATE_TELEMETRY_OUTBOX_DIR = dir;
delete process.env.THUMBGATE_NO_TELEMETRY;
delete process.env.DO_NOT_TRACK;
process.env.THUMBGATE_TELEMETRY = '1'; // pings are opt-in
const tel = require('../scripts/cli-telemetry');

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const files = () => fs.readdirSync(dir).sort();
const reset = () => { for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f)); };

test('a ping whose child never ran stays queued and the next detached ping hands it on', async () => {
  reset();
  const T0 = 1_800_000_000_000;
  const calls = [];
  const spawnFn = (cmd, args, opts) => { calls.push(opts.env); return { on() {}, unref() {} }; };

  // The hook shows the upgrade line and exits; its child is killed before sending anything.
  assert.equal(tel.trackEventDetached('first_block_upsell_shown', { gateId: 'force-push' }, { spawnFn, now: T0 }), true);
  const own = calls[0].THUMBGATE_TELEMETRY_OUTBOX_OWN;
  assert.ok(own && fs.existsSync(own), 'the ping is on disk before the child starts');
  assert.equal(JSON.parse(fs.readFileSync(own, 'utf8')).eventType, 'first_block_upsell_shown');
  assert.deepEqual(JSON.parse(calls[0].THUMBGATE_TELEMETRY_OUTBOX_FILES), []);

  // Two minutes later another detached ping runs: its child also gets the lost one to retry.
  tel.trackEventDetached('cli_doctor_pass', {}, { spawnFn, now: T0 + 120_000 });
  assert.deepEqual(JSON.parse(calls[1].THUMBGATE_TELEMETRY_OUTBOX_FILES), [own]);

  // That child delivers it; a 2xx removes it from the outbox.
  const sent = [];
  assert.equal(await tel.deliverOutbox([own], { send: async (p) => { sent.push(JSON.parse(p).eventType); return true; } }), 1);
  assert.deepEqual(sent, ['first_block_upsell_shown']);
  assert.equal(fs.existsSync(own), false);
});

test('a failed send keeps the ping for later, and a ping another child claimed is not sent twice', async () => {
  reset();
  const file = tel.queuePayload('{"eventType":"x"}', 1_800_000_000_000);
  assert.equal(await tel.deliverOutbox([file], { send: async () => false }), 0);
  assert.ok(fs.existsSync(file), 'kept after a failed send');
  fs.renameSync(file, `${file}.sending-99999`);
  let sends = 0;
  assert.equal(await tel.deliverOutbox([file], { send: async () => { sends += 1; return true; } }), 0);
  assert.equal(sends, 0);
});

test('only pings older than a minute are retried, week-old ones are dropped, and the outbox is capped', () => {
  reset();
  const now = 1_800_000_000_000;
  const young = tel.queuePayload('{}', now - 10_000);
  const old = tel.queuePayload('{}', now - 5 * 60_000);
  const stale = tel.queuePayload('{}', now - 8 * 24 * 60 * 60_000);
  assert.deepEqual(tel.pendingOutbox(now), [old]);
  assert.ok(fs.existsSync(young));
  assert.equal(fs.existsSync(stale), false);
  reset();
  for (let i = 0; i < 60; i += 1) tel.queuePayload('{}', now + i);
  assert.equal(files().length, 50);
});

test('a claim left by a killed sender goes back in the queue after its lease (Codex review on #5418)', () => {
  reset();
  const now = Date.now();
  const file = tel.queuePayload('{"eventType":"first_block_upsell_shown"}', now - 10 * 60_000);
  const claimed = `${file}.sending-424242`;
  fs.renameSync(file, claimed);
  assert.deepEqual(tel.pendingOutbox(now), [], 'a fresh claim is left alone');
  const past = new Date(now - 6 * 60_000);
  fs.utimesSync(claimed, past, past);
  assert.deepEqual(tel.pendingOutbox(now), [file]);
  assert.ok(fs.existsSync(file) && !fs.existsSync(claimed));
});
