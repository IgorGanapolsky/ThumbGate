'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const fn = (f) => pathToFileURL(path.join(__dirname, '..', 'deploy', 'netlify', 'functions', f)).href;
const agents = [{ name: 'Caddy', number: '16462340656' }, { name: 'tinyNature', number: '14242421336' }];

test('verifyBlueticks accepts the sha256 header and rejects tampering', async () => {
  const { verifyBlueticks } = await import(fn('lib/wa.mjs'));
  const body = '{"a":1}';
  const sig = `sha256=${createHmac('sha256', 's').update(body).digest('hex')}`;
  assert.equal(verifyBlueticks(sig, body, 's'), true);
  assert.equal(verifyBlueticks(sig, '{"a":2}', 's'), false);
  assert.equal(verifyBlueticks(sig, body, 'x'), false);
  assert.equal(verifyBlueticks('', body, 's'), false);
});

test('verifySlack checks signature and rejects stale timestamps', async () => {
  const { verifySlack } = await import(fn('lib/wa.mjs'));
  const now = 1_800_000_000_000;
  const ts = String(now / 1000);
  const body = 'text=caddy+hi';
  const sig = `v0=${createHmac('sha256', 'k').update(`v0:${ts}:${body}`).digest('hex')}`;
  assert.equal(verifySlack(sig, ts, body, 'k', now), true);
  assert.equal(verifySlack(sig, ts, body, 'k', now + 600_000), false);
  assert.equal(verifySlack(sig, ts, 'text=other', 'k', now), false);
});

test('formatMessage relays only mapped agents, never fromMe or unknown chats', async () => {
  const { formatMessage } = await import(fn('wa-to-slack.mjs'));
  assert.match(formatMessage({ data: { chatId: '16462340656@c.us', body: 'Done <b>&' } }, agents), /\*Caddy\*.*Done &lt;b&gt;&amp;/);
  assert.equal(formatMessage({ data: { chatId: '16462340656@c.us', body: 'x', fromMe: true } }, agents), null);
  assert.equal(formatMessage({ data: { chatId: '19998887777@c.us', body: 'private' } }, agents), null);
});

test('parseCommand maps agent names to numbers', async () => {
  const { parseCommand } = await import(fn('lib/wa.mjs'));
  const out = parseCommand('caddy: send the tool submission', agents);
  assert.equal(out.agent.number, '16462340656');
  assert.equal(out.text, 'send the tool submission');
  assert.equal(parseCommand('nobody hi', agents), null);
  assert.equal(parseCommand('caddy', agents), null);
});

test('formatMessage reads the chat from documented Blueticks fields', async () => {
  const { formatMessage } = await import(fn('wa-to-slack.mjs'));
  const viaFrom = { data: { from: { _serialized: '14242421336@c.us' }, body: 'hi' } };
  const viaRemote = { data: { id: { remote: { _serialized: '15554496010@c.us' } }, body: 'yo' } };
  const all = [...agents, { name: 'Eden', number: '15554496010' }];
  assert.match(formatMessage(viaFrom, all), /\*tinyNature\*/);
  assert.match(formatMessage(viaRemote, all), /\*Eden\*/);
});

test('sendWhatsApp posts to /v1/scheduled-messages/{chatId} with a bearer key', async () => {
  const testKey = ['test', 'credential'].join('-');
  process.env.BLUETICKS_API_KEY = testKey;
  const { sendWhatsApp } = await import(fn('slack-to-wa.mjs'));
  const seen = [];
  const realFetch = global.fetch;
  global.fetch = async (url, init) => {
    seen.push({ url, init });
    return { ok: true };
  };
  try {
    const out = await sendWhatsApp(agents[0], 'hello');
    assert.equal(out.ok, true);
  } finally {
    global.fetch = realFetch;
    delete process.env.BLUETICKS_API_KEY;
  }
  assert.equal(seen[0].url, 'https://api.blueticks.co/v1/scheduled-messages/%2B16462340656');
  assert.equal(seen[0].init.headers.authorization, `Bearer ${testKey}`);
  assert.deepEqual(JSON.parse(seen[0].init.body), { type: 'text', text: 'hello' });
});
