'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const mod = () => import(pathToFileURL(path.join(__dirname, '..', 'deploy', 'netlify', 'functions', 'linear-agent.mjs')).href);
const sign = (body, secret) => createHmac('sha256', secret).update(body).digest('hex');

test('verifyLinear accepts a fresh signed body and rejects bad, stale or missing ones', async () => {
  const { verifyLinear } = await mod();
  const now = Date.now();
  const body = JSON.stringify({ webhookTimestamp: now });
  assert.equal(verifyLinear(sign(body, 's'), body, 's', now), true);
  assert.equal(verifyLinear(sign(body, 'x'), body, 's', now), false);
  assert.equal(verifyLinear(sign(body, 's'), body, 's', now + 120_000), false);
  assert.equal(verifyLinear('', body, 's', now), false);
  assert.equal(verifyLinear(sign(body, 's'), body, '', now), false);
});

test('handler replies to a mention as an agent activity and ignores other events', async () => {
  const { default: handler } = await mod();
  process.env.LINEAR_WEBHOOK_SECRET = 'whsec';
  process.env.LINEAR_CLIENT_ID = 'id';
  process.env.LINEAR_CLIENT_SECRET = 'secret';
  const calls = [];
  const realFetch = global.fetch;
  global.fetch = async (url, init) => {
    calls.push({ url, init });
    const body = String(url).includes('oauth/token') ? { access_token: 't' } : { data: { agentActivityCreate: { success: true } } };
    return { ok: true, json: async () => body };
  };
  const realFetch2 = global.fetch;
  try {
    const mk = (extra) => {
      const body = JSON.stringify({ type: 'AgentSessionEvent', action: 'created', webhookTimestamp: Date.now(), agentSession: { id: 'sess1', issue: { identifier: 'AGENT-1', title: 'Demo' } }, ...extra });
      return new Request('https://x/f', { method: 'POST', body, headers: { 'linear-signature': sign(body, 'whsec') } });
    };
    const res = await handler(mk({}));
    assert.equal(res.status, 200);
    assert.equal(calls.length, 2);
    const sent = JSON.parse(calls[1].init.body);
    assert.equal(sent.variables.input.agentSessionId, 'sess1');
    assert.equal(sent.variables.input.content.type, 'response');
    assert.match(sent.variables.input.content.body, /AGENT-1/);
    assert.match(sent.variables.input.content.body, /thumbgate linear install/);
    assert.match(sent.variables.input.content.body, /Custom script/);
    global.fetch = async () => ({ ok: false, json: async () => ({}) });
    assert.equal((await handler(mk({}))).status, 500, 'failed reply must make Linear retry');
    global.fetch = realFetch2;
    calls.length = 0;
    assert.equal((await handler(mk({ action: 'other' }))).status, 200);
    assert.equal(calls.length, 0);
    const bad = new Request('https://x/f', { method: 'POST', body: '{}', headers: { 'linear-signature': 'nope' } });
    assert.equal((await handler(bad)).status, 401);
  } finally {
    global.fetch = realFetch;
  }
});
