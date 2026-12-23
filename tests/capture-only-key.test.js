'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ADMIN = 'admin-key-for-capture-only-test';
const CAPTURE = 'capture-only-key-0123456789abcdef';

test('capture-only key opens POST /v1/feedback/capture and nothing else', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-capture-key-'));
  const saved = {
    api: process.env.THUMBGATE_API_KEY,
    cap: process.env.THUMBGATE_CAPTURE_KEY,
    dir: process.env.THUMBGATE_FEEDBACK_DIR,
  };
  process.env.THUMBGATE_API_KEY = ADMIN;
  process.env.THUMBGATE_CAPTURE_KEY = CAPTURE;
  process.env.THUMBGATE_PRO_KEY = 'tg_pro_test_fixture'; // Pro fixture (license-format key)
  process.env.THUMBGATE_FEEDBACK_DIR = dir;
  const { startServer } = require('../src/api/server');
  const handle = await startServer({ port: 0, host: '127.0.0.1' });
  const origin = `http://127.0.0.1:${handle.port}`;
  const post = (key, body) => fetch(`${origin}/v1/feedback/capture`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  });
  try {
    const ok = await post(CAPTURE, { signal: 'down', reason: 'wrong-action', context: 'slack thumbs click' });
    assert.notEqual(ok.status, 401, 'capture-only key must be accepted on the capture route');
    assert.notEqual(ok.status, 403);
    const okBody = await ok.json();
    assert.deepEqual(
      Object.keys(okBody).sort(),
      ['accepted', 'feedbackId', 'promoted'],
      'capture-only responses are a minimal acknowledgement: no conversation window, no stored content',
    );

    const bad = await post('not-the-key', { signal: 'down', context: 'x' });
    assert.equal(bad.status, 401);

    const stats = await fetch(`${origin}/v1/feedback/stats`, { headers: { authorization: `Bearer ${CAPTURE}` } });
    assert.equal(stats.status, 401, 'capture-only key must not read feedback stats');
    const dash = await fetch(`${origin}/v1/dashboard`, { headers: { authorization: `Bearer ${CAPTURE}` } });
    assert.equal(dash.status, 401, 'capture-only key must not read the dashboard');
    const otherPost = await fetch(`${origin}/v1/feedback/rules`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${CAPTURE}` },
      body: '{}',
    });
    assert.equal(otherPost.status, 401, 'capture-only key must not open any other route');
  } finally {
    await new Promise((resolve) => handle.server.close(resolve));
    for (const [k, v] of [['THUMBGATE_API_KEY', saved.api], ['THUMBGATE_CAPTURE_KEY', saved.cap], ['THUMBGATE_FEEDBACK_DIR', saved.dir]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a capture key shorter than 24 characters is ignored', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-capture-key-short-'));
  const saved = {
    api: process.env.THUMBGATE_API_KEY,
    cap: process.env.THUMBGATE_CAPTURE_KEY,
    dir: process.env.THUMBGATE_FEEDBACK_DIR,
  };
  process.env.THUMBGATE_API_KEY = ADMIN;
  process.env.THUMBGATE_CAPTURE_KEY = 'short';
  process.env.THUMBGATE_FEEDBACK_DIR = dir;
  const { startServer } = require('../src/api/server');
  const handle = await startServer({ port: 0, host: '127.0.0.1' });
  try {
    const res = await fetch(`http://127.0.0.1:${handle.port}/v1/feedback/capture`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer short' },
      body: JSON.stringify({ signal: 'down', context: 'x' }),
    });
    assert.equal(res.status, 401);
  } finally {
    await new Promise((resolve) => handle.server.close(resolve));
    for (const [k, v] of [['THUMBGATE_API_KEY', saved.api], ['THUMBGATE_CAPTURE_KEY', saved.cap], ['THUMBGATE_FEEDBACK_DIR', saved.dir]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
