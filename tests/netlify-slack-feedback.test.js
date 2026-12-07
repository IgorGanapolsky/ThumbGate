'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const modUrl = pathToFileURL(path.join(__dirname, '..', 'deploy', 'netlify', 'functions', 'slack-feedback.mjs')).href;
const { POSITIVE_VALUE, NEGATIVE_VALUE, ACTION_ID } = require('../scripts/slack-feedback');

function signed(body, secret, ts = Math.floor(Date.now() / 1000)) {
  const sig = `v0=${createHmac('sha256', secret).update(`v0:${ts}:${body}`).digest('hex')}`;
  return { 'x-slack-request-timestamp': String(ts), 'x-slack-signature': sig };
}

function form(payload) {
  return new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
}

const click = (value) => ({
  type: 'block_actions',
  user: { id: 'U1' },
  channel: { id: 'C1' },
  message: { ts: '1.2', text: 'Opened a PR' },
  response_url: 'https://hooks.slack.test/resp',
  actions: [{ action_id: ACTION_ID, value }],
});

test('the function and scripts/slack-feedback.js agree on the action id and values', async () => {
  const { captureForAction } = await import(modUrl);
  assert.equal(captureForAction(click(POSITIVE_VALUE)).signal, 'up');
  assert.equal(captureForAction(click(NEGATIVE_VALUE)).signal, 'down');
  assert.equal(captureForAction(click('weird')), null);
});

test('a reason button becomes a down capture with reason and relatedFeedbackId', async () => {
  const { captureForAction } = await import(modUrl);
  const payload = { ...click(''), actions: [{ action_id: 'thumbgate_reason', value: 'unverified-claim|fb_1' }] };
  const out = captureForAction(payload);
  assert.equal(out.reason, 'unverified-claim');
  assert.equal(out.relatedFeedbackId, 'fb_1');
  assert.equal(captureForAction({ ...payload, actions: [{ action_id: 'thumbgate_reason', value: 'nope|fb_1' }] }), null);
});

test('every button the reason picker emits is accepted', async () => {
  const { captureForAction, reasonPickerBlocks } = await import(modUrl);
  const buttons = reasonPickerBlocks('fb_2').find((b) => b.type === 'actions').elements;
  assert.equal(buttons.length, 6);
  for (const b of buttons) {
    const out = captureForAction({ ...click(''), actions: [{ action_id: b.action_id, value: b.value }] });
    assert.ok(out, `${b.action_id} should be accepted`);
    assert.equal(out.relatedFeedbackId, 'fb_2');
    assert.equal(out.signal, 'down');
  }
});

test('handler rejects a bad signature and an unconfigured deploy; records a click and offers reasons', async () => {
  const mod = await import(modUrl);
  const handler = mod.default;
  const saved = { ...process.env };
  const realFetch = global.fetch;
  try {
    delete process.env.SLACK_SIGNING_SECRET;
    delete process.env.THUMBGATE_CAPTURE_KEY;
    assert.equal((await handler(new Request('https://x/hooks/slack-feedback', { method: 'POST', body: 'a=b' }))).status, 500);

    process.env.SLACK_SIGNING_SECRET = 's3';
    process.env.THUMBGATE_CAPTURE_KEY = 'k';
    const body = form(click(NEGATIVE_VALUE));
    assert.equal((await handler(new Request('https://x/hooks/slack-feedback', { method: 'POST', body, headers: signed(body, 'wrong') }))).status, 401);

    const calls = [];
    global.fetch = async (url, init) => {
      calls.push({ url: String(url), init });
      return { ok: true, status: 200, json: async () => ({ accepted: true, feedbackEvent: { id: 'fb_9' } }) };
    };
    const res = await handler(new Request('https://x/hooks/slack-feedback', { method: 'POST', body, headers: signed(body, 's3') }));
    assert.equal(res.status, 200);
    assert.equal(calls.length, 2);
    assert.match(calls[0].url, /\/v1\/feedback\/capture$/);
    assert.equal(calls[0].init.headers.authorization, 'Bearer k');
    assert.equal(JSON.parse(calls[0].init.body).signal, 'down');
    assert.equal(calls[1].url, 'https://hooks.slack.test/resp');
    assert.match(calls[1].init.body, /fb_9/);

    const upBody = form(click(POSITIVE_VALUE));
    calls.length = 0;
    await handler(new Request('https://x/hooks/slack-feedback', { method: 'POST', body: upBody, headers: signed(upBody, 's3') }));
    assert.equal(calls.length, 1, 'a thumbs-up gets no reason picker');
  } finally {
    global.fetch = realFetch;
    process.env = saved;
  }
});

test('with waitUntil the handler answers Slack before the capture call finishes', async () => {
  const { default: handler } = await import(modUrl);
  const saved = { ...process.env };
  const realFetch = global.fetch;
  try {
    process.env.SLACK_SIGNING_SECRET = 's3';
    process.env.THUMBGATE_CAPTURE_KEY = 'k';
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const calls = [];
    global.fetch = async (url) => {
      calls.push(String(url));
      await gate;
      return { ok: true, status: 200, json: async () => ({ accepted: true }) };
    };
    const pending = [];
    const body = form(click(POSITIVE_VALUE));
    const res = await handler(new Request('https://x/hooks/slack-feedback', { method: 'POST', body, headers: signed(body, 's3') }), { waitUntil: (p) => pending.push(p) });
    assert.equal(res.status, 200, 'answered while the capture call was still pending');
    assert.equal(pending.length, 1);
    release();
    await Promise.all(pending);
    assert.match(calls[0], /\/v1\/feedback\/capture$/);
  } finally {
    global.fetch = realFetch;
    process.env = saved;
  }
});
