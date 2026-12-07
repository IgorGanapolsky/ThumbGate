'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const bn = require('../scripts/block-notify');

const SECRET_URL = 'https://hooks.slack.com/services/T000/B000/SECRETSECRET';
const block = (at, gateId, outcome, extra = {}) => ({
  at: new Date(at).toISOString(), gateId, outcome, toolName: 'Bash', target: 'curl https://x.test/?token=abc123', repeats: 0, ...extra,
});

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'tg-notify-')); }

test('webhook url must be https (http only for localhost)', () => {
  assert.equal(bn.webhookUrlFrom({}), null);
  assert.equal(bn.webhookUrlFrom({ THUMBGATE_BLOCK_WEBHOOK: 'http://example.com/h' }), null);
  assert.equal(bn.webhookUrlFrom({ THUMBGATE_BLOCK_WEBHOOK: 'not a url' }), null);
  assert.equal(bn.webhookUrlFrom({ THUMBGATE_BLOCK_WEBHOOK: SECRET_URL }), SECRET_URL);
  assert.ok(bn.webhookUrlFrom({ THUMBGATE_BLOCK_WEBHOOK: 'http://127.0.0.1:9/h' }));
});

test('platform comes from the host', () => {
  assert.equal(bn.platformOf(SECRET_URL), 'slack');
  assert.equal(bn.platformOf('https://discord.com/api/webhooks/1/x'), 'discord');
  assert.equal(bn.platformOf('https://acme.webhook.office.com/webhookb2/x'), 'teams');
  assert.equal(bn.platformOf('https://example.com/hook'), 'generic');
});

test('message groups by gate, counts open and closed, and never carries the command', () => {
  const msg = bn.buildMessage([
    block(1000, 'gate-a', 'held'), block(2000, 'gate-a', 'overridden'), block(3000, 'gate-b', 'rerun-allowed'),
  ]);
  assert.equal(msg.title, 'ThumbGate blocked 3 calls');
  assert.equal(msg.open, 1);
  assert.match(msg.message, /gate-a on Bash: 1 open, 1 closed/);
  assert.match(msg.message, /gate-b on Bash: 0 open, 1 closed/);
  assert.doesNotMatch(msg.message, /token=abc123|curl/);
});

test('sends once: the cursor moves after success and blocks are not repeated', async () => {
  const dir = tmp();
  const report = { stores: [dir], blocks: [block(1000, 'gate-a', 'held'), block(2000, 'gate-b', 'held')] };
  const sent = [];
  const deps = { deliver: async (platform, url, title, message) => { sent.push({ platform, url, title, message }); } };
  const env = { THUMBGATE_BLOCK_WEBHOOK: SECRET_URL };

  const first = await bn.notifyNewBlocks({ report, env, deps });
  assert.equal(first.sent, true);
  assert.equal(first.count, 2);
  assert.equal(sent.length, 1);
  assert.equal(bn.readCursor(dir), 2000);

  const second = await bn.notifyNewBlocks({ report, env, deps });
  assert.equal(second.sent, false);
  assert.match(second.reason, /no new blocks/);
  assert.equal(sent.length, 1);

  const later = { stores: [dir], blocks: [...report.blocks, block(3000, 'gate-c', 'overridden')] };
  const third = await bn.notifyNewBlocks({ report: later, env, deps });
  assert.equal(third.count, 1);
  assert.equal(bn.readCursor(dir), 3000);
});

test('a failed send keeps the cursor and the error never carries the url', async () => {
  const dir = tmp();
  const report = { stores: [dir], blocks: [block(1000, 'gate-a', 'held')] };
  const deps = { deliver: async (_p, url) => { const e = new Error(`failed posting to ${url}`); e.status = 500; throw e; } };
  const res = await bn.notifyNewBlocks({ report, env: { THUMBGATE_BLOCK_WEBHOOK: SECRET_URL }, deps });
  assert.equal(res.sent, false);
  assert.equal(res.reason, 'webhook HTTP 500');
  assert.ok(!JSON.stringify(res).includes('SECRETSECRET'));
  assert.equal(bn.readCursor(dir), 0);
});

test('dry run shows the message and leaves the cursor alone', async () => {
  const dir = tmp();
  const report = { stores: [dir], blocks: [block(1000, 'gate-a', 'held')] };
  let called = false;
  const res = await bn.notifyNewBlocks({
    report, env: { THUMBGATE_BLOCK_WEBHOOK: SECRET_URL }, dryRun: true, deps: { deliver: async () => { called = true; } },
  });
  assert.equal(res.dryRun, true);
  assert.equal(called, false);
  assert.equal(bn.readCursor(dir), 0);
  assert.ok(!JSON.stringify(res).includes('SECRETSECRET'));
});

test('without a webhook nothing is sent', async () => {
  const res = await bn.notifyNewBlocks({ report: { stores: [tmp()], blocks: [block(1, 'g', 'held')] }, env: {} });
  assert.equal(res.sent, false);
  assert.match(res.reason, /THUMBGATE_BLOCK_WEBHOOK/);
});

test('the real sender posts the platform payload and surfaces only the status on failure', async () => {
  const http = require('node:http');
  const seen = [];
  const server = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => { b += c; });
    req.on('end', () => { seen.push({ url: req.url, body: JSON.parse(b) }); res.statusCode = req.url === '/bad' ? 500 : 200; res.end('ok'); });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await bn.postJson(`${base}/ok`, bn.payloadFor('slack', 'T', 'M'));
    assert.deepEqual(seen[0].body, { text: '*T*\nM' });
    assert.deepEqual(bn.payloadFor('generic', 'T', 'M'), { title: 'T', message: 'M' });
    await assert.rejects(bn.postJson(`${base}/bad`, {}), (e) => e.status === 500 && !String(e.message).includes('127.0.0.1'));
  } finally { server.close(); }
});
