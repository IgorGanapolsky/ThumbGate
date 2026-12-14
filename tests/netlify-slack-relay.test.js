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

test('respect direct, group and broadcast mentions, private messages and app events', async () => {
  const { relayableMessage, relayText } = await import(modUrl);
  for (const text of ['<@U2>', '<@W1|name>', '<!subteam^S2|group>', '<!here>', '<!channel>', '<!everyone>']) {
    assert.equal(relayableMessage({ ...human, text }), null);
  }
  for (const patch of [{ channel: 'D1' }, { channel_type: 'mpim' }, { app_id: 'A' }, { bot_profile: {} }]) {
    assert.equal(relayableMessage({ ...human, ...patch }), null);
  }
  assert.doesNotMatch(relayText(['U2', 'U3']), /<@/);
});

async function simulate(t, options = {}) {
  const { default: handler } = await import(modUrl);
  const previous = { ...process.env };
  t.after(() => { process.env = previous; });
  Object.assign(process.env, {
    SLACK_SIGNING_SECRET: 'test', SLACK_BOT_TOKEN: 'bot', SLACK_USER_TOKEN: 'never',
    SLACK_RELAY_CHANNELS: options.channels ?? 'C1', SLACK_RELAY_OWNER: options.owner || '',
    SLACK_RELAY_SKIP: options.skip || '', SLACK_RELAY_DM: 'Kiwi', SLACK_RELAY_AS_USER: 'Instinct',
    SLACK_RELAY_SOLO: 'Pally',
  });
  const posts = [];
  const calls = [];
  const users = options.users || { U1: 'human', U2: 'kiwi', U3: 'pally', U4: 'instinct' };
  const ok = (data) => Response.json({ ok: true, ...data });
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const method = url.split('/').pop();
    calls.push([method, init.headers.authorization, init.headers['content-type']]);
    const params = new URLSearchParams(init.body);
    if (method === 'conversations.info') return ok({ channel: { name: options.channelName } });
    if (method === 'auth.test') return ok({ user_id: 'U0' });
    if (method === 'conversations.members') return ok(params.get('cursor') === 'next'
      ? { members: Object.keys(users) } : { members: ['U0'], response_metadata: { next_cursor: 'next' } });
    if (method === 'users.info') {
      const id = params.get('user');
      return ok({ user: { name: users[id], is_bot: id !== 'U1', deleted: options.deleted === id } });
    }
    if (method === 'conversations.replies') {
      if (options.historyError) return ok({ ok: false, error: 'missing_scope' });
      return ok(params.get('cursor') === 'more'
        ? { messages: options.history || posts.map(({ text }) => ({ user: 'U0', text })) }
        : { messages: [], response_metadata: { next_cursor: 'more' } });
    }
    if (method === 'chat.postMessage') posts.push(JSON.parse(init.body));
    return ok({});
  });
  async function send(patch = {}, extra = {}) {
    const body = JSON.stringify({ type: 'event_callback', event: { ...human, ...patch } });
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = 'v0=' + createHmac('sha256', 'test').update('v0:' + ts + ':' + body).digest('hex');
    const res = await handler(new Request('https://x/hooks/slack-relay', {
      method: 'POST', body, headers: { 'x-slack-request-timestamp': ts, 'x-slack-signature': sig, ...extra },
    }));
    assert.equal(res.status, 200);
  }
  return { posts, calls, send };
}

test('audio gets one owner across concurrent events, redelivery and retries, no user sends', async (t) => {
  const { posts, calls, send } = await simulate(t);
  const file = { subtype: 'file_share', text: '', files: [{ id: 'F1' }] };
  await Promise.all([send(file), send(file)]);
  await send(file);
  await send({ ts: '2.1' }, { 'x-slack-retry-num': '1' });
  await send({ text: '<@U2> take this', ts: '2.2' });
  assert.equal(posts.length, 1);
  assert.equal(posts[0].channel, 'C1');
  assert.equal(posts[0].thread_ts, human.ts);
  assert.deepEqual(posts[0].text.match(/<@[^>]+>/g), ['<@U4>']);
  assert.match(posts[0].text, /ACCEPTED.*BLOCKED.*VERIFIED/);
  assert.doesNotMatch(posts[0].text, /https:|Everyone answer/);
  for (const [method, token, type] of calls) {
    assert.equal(token, 'Bearer bot');
    assert.notEqual(method, 'conversations.open');
    assert.match(type, method === 'chat.postMessage' ? /application\/json/ : /form-urlencoded/);
  }
});

for (const opts of [{ owner: 'U0' }, { owner: 'U1' }, { owner: 'U9' }, { skip: 'Instinct' },
  { skip: 'U4' }, { deleted: 'U4' }, { users: { U1: 'instinct', U2: 'instinct', U3: 'instinct' } },
  { owner: 'U3,U4' }]) {
  test('ineligible owner stays unassigned ' + JSON.stringify(opts), async (t) => {
    const { posts, send } = await simulate(t, opts);
    await send();
    await send();
    assert.equal(posts.length, 1);
    assert.match(posts[0].text, /^Unassigned/);
    assert.doesNotMatch(posts[0].text, /<@/);
  });
}
test('one configured bot can be selected, even with legacy settings', async (t) => {
  const { posts, send } = await simulate(t, { owner: 'U3', channels: '', channelName: 'agent-cockpit' });
  await send();
  assert.equal(posts.length, 1);
  assert.match(posts[0].text, /^<@U3>/);
});
test('no implicit routing to other channels', async (t) => {
  const { posts, send } = await simulate(t, { channels: '', channelName: 'general' });
  await send();
  assert.equal(posts.length, 0);
});
test('existing legacy response on next page prevents another wake', async (t) => {
  const { posts, send } = await simulate(t, { history: [{ user: 'U0', text: 'Everyone answer in this thread' }] });
  await send();
  assert.equal(posts.length, 0);
});
test('missing thread access fails closed and reports the API dependency', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  const { posts, send } = await simulate(t, { historyError: true });
  await send();
  assert.equal(posts.length, 0);
  assert.match(log.mock.calls[0].arguments[0], /conversations.replies: missing_scope/);
});
