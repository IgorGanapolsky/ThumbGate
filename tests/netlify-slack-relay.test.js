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
  assert.ok(relayableMessage({ ...human, subtype: 'file_share', files: [{ id: 'F1' }] }));
  assert.ok(relayableMessage({ ...human, subtype: 'file_share', text: '', files: [{ id: 'F1' }] }));
  assert.equal(relayableMessage({ ...human, subtype: 'bot_message' }), null);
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

test('reads are form-encoded and membership pages are followed', async () => {
  process.env.SLACK_SIGNING_SECRET = 's3';
  process.env.SLACK_BOT_TOKEN = 'dummy-credential';
  delete process.env.SLACK_RELAY_CHANNELS;
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const method = String(url).split('/').pop();
    calls.push({ method, type: init.headers['content-type'], body: String(init.body) });
    const ok = (o) => new Response(JSON.stringify({ ok: true, ...o }));
    if (method === 'auth.test') return ok({ user_id: 'USELF' });
    if (method === 'conversations.members') return ok(/cursor=p2/.test(String(init.body)) ? { members: ['UBOT2'] } : { members: ['UHUMAN', 'UBOT1'], response_metadata: { next_cursor: 'p2' } });
    if (method === 'users.info') return ok({ user: { is_bot: /UBOT/.test(String(init.body)), name: 'a' } });
    return ok({});
  };
  try {
    const { default: handler } = await import(modUrl);
    const body = JSON.stringify({ type: 'event_callback', event: human });
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = `v0=${createHmac('sha256', 's3').update(`v0:${ts}:${body}`).digest('hex')}`;
    const res = await handler(new Request('https://x/hooks/slack-relay', { method: 'POST', body, headers: { 'x-slack-request-timestamp': ts, 'x-slack-signature': sig } }));
    assert.equal(res.status, 200);
    const read = calls.find((c) => c.method === 'conversations.members');
    assert.equal(read.type, 'application/x-www-form-urlencoded');
    assert.match(read.body, /channel=C1/);
    const post = calls.find((c) => c.method === 'chat.postMessage');
    assert.match(post.body, /<@UBOT1> <@UBOT2>/);
    assert.match(post.body, /"thread_ts":"1.1"/);
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.SLACK_BOT_TOKEN;
  }
});

test('relay text points every agent at the shared Drive coordination log', async () => {
  const { relayText } = await import(modUrl);
  const text = relayText(['U9']);
  assert.match(text, /^<@U9> /);
  assert.match(text, /1TCdfHIUgEgH7fwZ-Slq5svWOKOV5WDtHY38C6exW8b4/);
  assert.match(text, /STARTED/);
  assert.match(text, /RESULT/);
});
