'use strict';

// ThumbGate SDK for chatbot builders (adapters/chatbot). Synthetic secrets only; no command runs.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const { createChatbotGuard, createGuardServer } = require('../adapters/chatbot');

const FAKE_KEY = ['sk', 'ant', 'api03', 'Qw7'.repeat(30)].join('-');

function withHome(fn) {
  return async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-chatbot-'));
    // npm sets INIT_CWD/PWD to the checkout; the path resolver prefers them over the injected cwd,
    // so strip them or feedback lands in the repo's own .thumbgate (fails in CI under npm).
    const keys = ['HOME', 'THUMBGATE_FEEDBACK_DIR', 'INIT_CWD', 'PWD', 'CLAUDE_PROJECT_DIR', 'THUMBGATE_PROJECT_DIR'];
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    for (const k of keys.slice(2)) delete process.env[k];
    process.env.HOME = home;
    process.env.THUMBGATE_FEEDBACK_DIR = path.join(home, 'fb');
    try { await fn(home); } finally {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      fs.rmSync(home, { recursive: true, force: true });
    }
  };
}

test('check blocks a catastrophic shell command and allows a harmless one', withHome(async () => {
  const guard = createChatbotGuard();
  const bad = await guard.check({ name: 'run_shell', args: { command: 'rm -rf /' } });
  assert.equal(bad.allowed, false);
  assert.ok(bad.reason.length > 0);
  const ok = await guard.check({ name: 'get_weather', args: { city: 'Miami' } });
  assert.deepEqual(ok, { allowed: true, reason: '' });
}));

test('guardTools never runs a blocked tool and tells the model why', withHome(async () => {
  let ran = false;
  const blocked = [];
  const guard = createChatbotGuard({ onBlock: (b) => blocked.push(b) });
  const tools = guard.guardTools({
    run_shell: async () => { ran = true; return 'ran'; },
    get_weather: async ({ city }) => `sunny in ${city}`,
  });
  const out = await tools.run_shell({ command: 'rm -rf /' });
  assert.equal(ran, false);
  assert.equal(out.blocked, true);
  assert.match(out.message, /ThumbGate blocked/);
  assert.equal(blocked.length, 1);
  assert.equal(await tools.get_weather({ city: 'Miami' }), 'sunny in Miami');
}));

test('guardTools redacts secrets in tool results', withHome(async () => {
  const guard = createChatbotGuard();
  const tools = guard.guardTools({ read_note: async () => `key is ${FAKE_KEY}` });
  const out = await tools.read_note({});
  assert.ok(!out.includes(FAKE_KEY));
  assert.match(out, /REDACTED/);
}));

test('feedback records a thumbs-down with a lesson', withHome(async () => {
  const guard = createChatbotGuard();
  const res = guard.feedback('down', { context: 'bot emailed the wrong person', whatWentWrong: 'sent without asking', whatToChange: 'ask before sending email', tags: ['chatbot'] });
  assert.equal(res.accepted, true);
  assert.equal(guard.feedback('sideways', { context: 'x' }).accepted, false);
}));

function call(port, method, urlPath, body, token) {
  return new Promise((resolve, reject) => {
    const req = http.request({ port, method, path: urlPath, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) } }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: data ? JSON.parse(data) : {} }));
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

test('HTTP server lets a mobile or web client check, scrub and send feedback', withHome(async () => {
  const server = createGuardServer({ token: 's3cret-token' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  try {
    assert.equal((await call(port, 'POST', '/v1/check', { name: 'run_shell', args: { command: 'rm -rf /' } })).status, 401);
    const check = await call(port, 'POST', '/v1/check', { name: 'run_shell', args: { command: 'rm -rf /' } }, 's3cret-token');
    assert.equal(check.status, 200);
    assert.equal(check.body.allowed, false);
    const scrub = await call(port, 'POST', '/v1/scrub', { result: `k ${FAKE_KEY}` }, 's3cret-token');
    assert.ok(!JSON.stringify(scrub.body).includes(FAKE_KEY));
    const fb = await call(port, 'POST', '/v1/feedback', { signal: 'up', context: 'good answer' }, 's3cret-token');
    assert.equal(fb.body.accepted, true);
    assert.equal((await call(port, 'GET', '/health', null)).body.ok, true);
    assert.equal((await call(port, 'POST', '/v1/check', {}, 's3cret-token')).status, 400);
  } finally { await new Promise((r) => server.close(r)); }
}));

test('server never starts without a token, loopback or not', () => {
  assert.throws(() => createGuardServer(), /token/i);
  assert.throws(() => createGuardServer({ host: '127.0.0.1' }), /token/i);
  assert.throws(() => createGuardServer({ token: 'short' }), /token/i);
});

test('scrub keeps Dates, Buffers and nested non-plain values intact', withHome(async () => {
  const guard = createChatbotGuard();
  const at = new Date('2026-12-15T00:00:00Z');
  const buf = Buffer.from('abc');
  const out = guard.scrub({ at, buf, list: [at, `k ${FAKE_KEY}`], n: 3 });
  assert.equal(out.at, at);
  assert.equal(out.buf, buf);
  assert.equal(out.list[0], at);
  assert.ok(!out.list[1].includes(FAKE_KEY));
  assert.equal(out.n, 3);
}));

test('feedback uses the configured cwd, the same project store as check()', withHome(async (home) => {
  delete process.env.THUMBGATE_FEEDBACK_DIR;
  const project = path.join(home, 'bot-project');
  fs.mkdirSync(project, { recursive: true });
  const guard = createChatbotGuard({ cwd: project });
  const res = guard.feedback('down', { context: 'bot sent a message to the wrong person', whatWentWrong: 'sent without asking first', whatToChange: 'ask before sending any message' });
  assert.equal(res.accepted, true);
  const found = [];
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p); else if (e.name === 'feedback-log.jsonl') found.push(p);
    }
  })(home);
  assert.ok(found.length > 0, 'a feedback log is written under the temp home');
  assert.ok(found.every((p) => p.startsWith(project)), `feedback log must live under the bot project, got ${found.join(', ')}`);
}));
