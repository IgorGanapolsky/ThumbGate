'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createHmac } = require('node:crypto');

const modUrl = pathToFileURL(path.join(__dirname, '..', 'deploy', 'netlify', 'functions', 'slack-relay.mjs')).href;

const human = { type: 'message', user: 'U1', channel: 'C1', ts: '1.1', text: 'is anybody blocked?' };

test('relayableMessage accepts a top-level human message and rejects loops', async () => {
  const { relayableMessage } = await import(modUrl);
  assert.ok(relayableMessage(human));
  assert.equal(relayableMessage({ ...human, bot_id: 'B1' }), null);
  assert.equal(relayableMessage({ ...human, subtype: 'message_changed' }), null);
  assert.equal(relayableMessage({ ...human, thread_ts: '0.5' }), null);
  assert.equal(relayableMessage({ ...human, text: '<@U2> <@U3> <@U4> hi' }), null);
  assert.equal(relayableMessage(human, ['C9']), null);
  assert.ok(relayableMessage(human, ['C1']));
});

test('relayText mentions every app', async () => {
  const { relayText } = await import(modUrl);
  const text = relayText(['U2', 'U3']);
  assert.ok(text.startsWith('<@U2> <@U3> '));
});

test('handler verifies the signature and answers the url_verification challenge', async () => {
  process.env.SLACK_SIGNING_SECRET = 's3';
  delete process.env.SLACK_BOT_TOKEN;
  const { default: handler } = await import(modUrl);
  const body = JSON.stringify({ type: 'url_verification', challenge: 'abc' });
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = `v0=${createHmac('sha256', 's3').update(`v0:${ts}:${body}`).digest('hex')}`;
  const ok = await handler(new Request('https://x/hooks/slack-relay', { method: 'POST', body, headers: { 'x-slack-request-timestamp': ts, 'x-slack-signature': sig } }));
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).challenge, 'abc');
  const bad = await handler(new Request('https://x/hooks/slack-relay', { method: 'POST', body, headers: { 'x-slack-request-timestamp': ts, 'x-slack-signature': 'v0=bad' } }));
  assert.equal(bad.status, 401);
});
