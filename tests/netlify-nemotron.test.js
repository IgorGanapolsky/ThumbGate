'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const fn = (f) => pathToFileURL(path.join(__dirname, '..', 'deploy', 'netlify', 'functions', f)).href;

function okFetch(content = 'pong') {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content } }] }) };
  };
  return { impl, calls };
}

test('askFree allows only free NVIDIA slugs and redacts secrets before sending', async () => {
  const { askFree, DEFAULT_MODEL } = await import(fn('lib/nemotron.mjs'));
  const { impl, calls } = okFetch();
  const out = await askFree({ prompt: 'say pong sk-or-v1-ABCDEFGHIJKLMNOPQRSTUV', key: 'k', fetchImpl: impl });
  assert.equal(out.ok, true);
  assert.equal(out.reply, 'pong');
  const sent = JSON.parse(calls[0].init.body);
  assert.equal(sent.model, DEFAULT_MODEL);
  assert.doesNotMatch(sent.messages[0].content, /ABCDEFGHIJKLMNOPQRSTUV/);
  for (const bad of ['openai/gpt-4o', 'nvidia/nemotron-nano-9b-v2', 'nvidia/x:free/../y', 'nvidia/x:paid']) {
    const res = await askFree({ prompt: 'hi', model: bad, key: 'k', fetchImpl: impl });
    assert.equal(res.ok, false, bad);
    assert.equal(res.status, 400);
  }
  assert.equal(calls.length, 1, 'rejected models never reach OpenRouter');
  assert.equal((await askFree({ prompt: ' ', key: 'k', fetchImpl: impl })).status, 400);
  assert.equal((await askFree({ prompt: 'x'.repeat(4001), key: 'k', fetchImpl: impl })).status, 400);
  assert.equal((await askFree({ prompt: 'hi', fetchImpl: impl })).status, 503);
});

test('askFree reports upstream errors without leaking the key', async () => {
  const { askFree } = await import(fn('lib/nemotron.mjs'));
  const impl = async () => ({ ok: false, status: 401, text: async () => 'bad key sk-or-v1-ABCDEFGHIJKLMNOPQRSTUV' });
  const out = await askFree({ prompt: 'hi', key: 'k', fetchImpl: impl });
  assert.equal(out.ok, false);
  assert.match(out.error, /openrouter 401/);
  assert.doesNotMatch(out.error, /ABCDEFGHIJKLMNOPQRSTUV/);
});

test('rate limiter caps requests per window', async () => {
  const { makeLimiter } = await import(fn('lib/nemotron.mjs'));
  const allow = makeLimiter(2, 1000);
  assert.deepEqual([allow(0), allow(10), allow(20)], [true, true, false]);
  assert.equal(allow(1500), true);
});

test('slash command rejects bad signatures and bad response URLs', async () => {
  const mod = await import(fn('nemotron.mjs'));
  assert.equal(mod.safeResponseUrl('https://hooks.slack.com/commands/T/1/x'), 'https://hooks.slack.com/commands/T/1/x');
  assert.equal(mod.safeResponseUrl('https://evil.example/x'), null);
  assert.equal(mod.safeResponseUrl('http://hooks.slack.com/x'), null);
  assert.equal(mod.safeResponseUrl('not a url'), null);
  process.env.SLACK_SIGNING_SECRET = 'k';
  const body = 'text=hi&response_url=https%3A%2F%2Fhooks.slack.com%2Fx';
  const res = await mod.default(new Request('https://x/hooks/nemotron', { method: 'POST', body, headers: { 'x-slack-signature': 'v0=bad', 'x-slack-request-timestamp': String(Math.floor(Date.now() / 1000)) } }), {});
  assert.equal(res.status, 401);
  assert.equal((await mod.default(new Request('https://x', { method: 'GET' }), {})).status, 405);
});

test('a signed slash command acks at once and posts the answer through waitUntil', async () => {
  const mod = await import(fn('nemotron.mjs'));
  process.env.SLACK_SIGNING_SECRET = 'k';
  process.env.OPENROUTER_API_KEY = 'or-key';
  const posted = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    posted.push({ url: String(url), body: init.body });
    if (String(url).includes('openrouter')) return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: 'forty-two' } }] }) };
    return { ok: true, status: 200, text: async () => 'ok' };
  };
  try {
    const body = 'text=meaning+of+life&response_url=https%3A%2F%2Fhooks.slack.com%2Fcommands%2Fx';
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = `v0=${createHmac('sha256', 'k').update(`v0:${ts}:${body}`).digest('hex')}`;
    const jobs = [];
    const res = await mod.default(new Request('https://x', { method: 'POST', body, headers: { 'x-slack-signature': sig, 'x-slack-request-timestamp': ts } }), { waitUntil: (p) => jobs.push(p) });
    assert.equal(res.status, 200);
    assert.match((await res.json()).text, /Asking Nemotron/);
    await Promise.all(jobs);
    const follow = posted.find((p) => new URL(p.url).hostname === 'hooks.slack.com');
    assert.match(follow.body, /forty-two/);
    assert.match(follow.body, /replace_original/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('bearer relay returns the reply, wrong token is refused', async () => {
  const mod = await import(fn('nemotron.mjs'));
  process.env.NEMOTRON_RELAY_TOKEN = 'relay-token';
  process.env.OPENROUTER_API_KEY = 'or-key';
  const realFetch = globalThis.fetch;
  globalThis.fetch = okFetch('hello').impl;
  try {
    const good = await mod.default(new Request('https://x', { method: 'POST', body: JSON.stringify({ prompt: 'hi' }), headers: { authorization: 'Bearer relay-token' } }), {});
    assert.equal(good.status, 200);
    assert.equal((await good.json()).reply, 'hello');
    const paid = await mod.default(new Request('https://x', { method: 'POST', body: JSON.stringify({ prompt: 'hi', model: 'openai/gpt-4o' }), headers: { authorization: 'Bearer relay-token' } }), {});
    assert.equal(paid.status, 400);
    const bad = await mod.default(new Request('https://x', { method: 'POST', body: JSON.stringify({ prompt: 'hi' }), headers: { authorization: 'Bearer nope' } }), {});
    assert.equal(bad.status, 401);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('prompts with secrets are redacted in Slack messages, and every attempt logs one KPI line', async () => {
  const mod = await import(fn('nemotron.mjs'));
  process.env.SLACK_SIGNING_SECRET = 'k';
  process.env.OPENROUTER_API_KEY = 'or-key';
  const fake = ['sk', 'or', 'v1', 'ABCDEFGHIJKLMNOPQRSTUV'].join('-');
  const posted = [];
  const lines = [];
  const realFetch = globalThis.fetch;
  const realLog = console.log;
  console.log = (line) => lines.push(String(line));
  globalThis.fetch = async (url, init) => {
    posted.push({ url: String(url), body: String(init.body) });
    if (String(url).includes('openrouter')) return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: `echo ${fake}` } }] }) };
    return { ok: true, status: 200, text: async () => 'ok' };
  };
  try {
    const body = `text=${encodeURIComponent(`use ${fake}`)}&response_url=https%3A%2F%2Fhooks.slack.com%2Fcommands%2Fx`;
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = `v0=${createHmac('sha256', 'k').update(`v0:${ts}:${body}`).digest('hex')}`;
    const jobs = [];
    const res = await mod.default(new Request('https://x', { method: 'POST', body, headers: { 'x-slack-signature': sig, 'x-slack-request-timestamp': ts } }), { waitUntil: (p) => jobs.push(p) });
    await Promise.all(jobs);
    assert.doesNotMatch(await res.text(), /ABCDEFGHIJKLMNOPQRSTUV/);
    assert.doesNotMatch(posted.find((p) => new URL(p.url).hostname === 'hooks.slack.com').body, /ABCDEFGHIJKLMNOPQRSTUV/);
    await mod.default(new Request('https://x', { method: 'POST', body: 'text=hi', headers: { 'x-slack-signature': 'v0=bad', 'x-slack-request-timestamp': ts } }), {});
  } finally {
    globalThis.fetch = realFetch;
    console.log = realLog;
  }
  const kpis = lines.map((l) => JSON.parse(l)).filter((l) => l.kpi === 'tool_attempt');
  assert.deepEqual(kpis.map((k) => k.outcome), ['ok', 'denied']);
  assert.ok(kpis.every((k) => k.surface === 'slack-command' && !JSON.stringify(k).includes('ABCDEFGHIJKLMNOPQRSTUV')));
});

test('a thrown fetch becomes a clean failure instead of a crash', async () => {
  const { askFree } = await import(fn('lib/nemotron.mjs'));
  const out = await askFree({ prompt: 'hi', key: 'k', fetchImpl: async () => { throw new Error('boom'); } });
  assert.deepEqual({ ok: out.ok, status: out.status }, { ok: false, status: 502 });
});

test('MCP endpoint lists and calls ask_nemotron, and needs the bearer token', async () => {
  const mod = await import(fn('nemotron-mcp.mjs'));
  process.env.NEMOTRON_RELAY_TOKEN = 'relay-token';
  process.env.OPENROUTER_API_KEY = 'or-key';
  const call = (msg, auth = 'Bearer relay-token') =>
    mod.default(new Request('https://x', { method: 'POST', body: JSON.stringify(msg), headers: { authorization: auth } }));
  assert.equal((await call({ jsonrpc: '2.0', id: 1, method: 'ping' }, 'Bearer nope')).status, 401);
  const init = await (await call({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })).json();
  assert.equal(init.result.serverInfo.name, 'thumbgate-nemotron');
  assert.equal((await call({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  const list = await (await call({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).json();
  assert.deepEqual(list.result.tools.map((t) => t.name), ['ask_nemotron']);
  const realFetch = globalThis.fetch;
  globalThis.fetch = okFetch('pong').impl;
  try {
    const ok = await (await call({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'ask_nemotron', arguments: { prompt: 'ping' } } })).json();
    assert.equal(ok.result.content[0].text, 'pong');
    const paid = await (await call({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'ask_nemotron', arguments: { prompt: 'ping', model: 'openai/gpt-4o' } } })).json();
    assert.equal(paid.result.isError, true);
  } finally {
    globalThis.fetch = realFetch;
  }
  const unknown = await (await call({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'other' } })).json();
  assert.equal(unknown.error.code, -32602);
});
