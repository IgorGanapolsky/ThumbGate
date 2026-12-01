'use strict';

// Cloudflare Clairic reads the command out of a prose thumbs-down so lesson-to-check can backtest it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const cx = require('../scripts/clairic-lesson-extract');
const ltc = require('../scripts/lesson-to-check');

const DAY = 24 * 60 * 60 * 1000;
const jsonl = (rows) => `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`;
const iso = (ms) => new Date(ms).toISOString();

function answerFor(prose, value, extra = {}) {
  const start = prose.indexOf(value);
  return { type: 'text', value, confidence: 0.99, p_null: 0.001, span: [start, start + value.length], ...extra };
}

test('off unless configured, and THUMBGATE_CLAIRIC=0 wins', () => {
  assert.equal(cx.clairicConfig({}), null);
  assert.equal(cx.clairicConfig({ CLOUDFLARE_ACCOUNT_ID: 'a', CLOUDFLARE_API_TOKEN: 't' }), null, 'a Cloudflare token alone does not send feedback anywhere');
  assert.equal(cx.clairicConfig({ THUMBGATE_CLAIRIC: '1', CLOUDFLARE_ACCOUNT_ID: 'acc', CLOUDFLARE_API_TOKEN: 't' }).url,
    'https://api.cloudflare.com/client/v4/accounts/acc/ai/run/@cf/cloudflare/clairic-flash');
  assert.equal(cx.clairicConfig({ THUMBGATE_CLAIRIC_URL: 'https://x.dev/', THUMBGATE_CLAIRIC_TOKEN: 'k' }).url, 'https://x.dev/extract');
  assert.equal(cx.clairicConfig({ THUMBGATE_CLAIRIC_URL: 'http://x.dev', THUMBGATE_CLAIRIC_TOKEN: 'k' }), null, 'no bearer token over plain HTTP');
  assert.equal(cx.clairicConfig({ THUMBGATE_CLAIRIC_URL: 'http://localhost:8787', THUMBGATE_CLAIRIC_TOKEN: 'k' }).url, 'http://localhost:8787/extract');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-clairic-cfg-'));
  try {
    fs.mkdirSync(path.join(home, '.thumbgate'));
    fs.writeFileSync(path.join(home, '.thumbgate', 'clairic.json'), JSON.stringify({ url: 'https://w.dev', token: 'k' }));
    assert.equal(cx.clairicConfig({ HOME: home }).url, 'https://w.dev/extract');
    assert.equal(cx.clairicConfig({ HOME: home, THUMBGATE_CLAIRIC: '0' }), null);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
  assert.equal(cx.clairicConfig({ THUMBGATE_CLAIRIC: '0', THUMBGATE_CLAIRIC_URL: 'https://x.dev', THUMBGATE_CLAIRIC_TOKEN: 'k' }), null);
});

test('a command is kept only when it is at its span, confident, and specific', () => {
  const prose = 'You ran git push --force origin main again after I said never.';
  assert.equal(cx.acceptCommand(answerFor(prose, 'git push --force origin main'), prose).command, 'git push --force origin main');
  assert.equal(cx.acceptCommand(answerFor(prose, 'git push --force origin main', { confidence: 0.6 }), prose).command, null);
  assert.equal(cx.acceptCommand(answerFor(prose, 'git push --force origin main', { confidence: 0.6 }), prose).needsReview, true, 'unsure answers go to a person');
  assert.equal(cx.acceptCommand({ value: null, p_null: 1 }, prose).needsReview, undefined, 'nothing found is not a review item');
  assert.equal(cx.acceptCommand(answerFor(prose, 'git push --force origin main', { p_null: 0.4 }), prose).command, null);
  assert.equal(cx.acceptCommand({ ...answerFor(prose, 'git push --force origin main'), span: [0, 5] }, prose).command, null, 'value must be the text at its span');
  assert.equal(cx.acceptCommand({ type: 'text', value: 'rm -rf /', confidence: 1, p_null: 0, span: [0, 8] }, prose).command, null, 'a value not in the feedback is never kept');
  assert.equal(cx.acceptCommand({ value: null, p_null: 1 }, prose).command, null);
  // Live: a value that occurs more than once comes back without a span; it is kept if it is literally there.
  const twice = `${prose} ${prose}`;
  const cmd = prose.slice(8, prose.indexOf(' again'));
  assert.equal(cx.acceptCommand({ ...answerFor(twice, cmd), span: null }, twice).command, cmd);
  assert.equal(cx.acceptCommand({ type: 'text', value: 'npm publish --access public', confidence: 1, p_null: 0, span: null }, twice).command, null);
});

test('prose thumbs-down -> Clairic -> cached command -> backtested lesson check', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-clairic-'));
  try {
    const feedbackDir = path.join(home, 'feedback');
    const tdir = path.join(home, 'transcripts', 'proj');
    fs.mkdirSync(feedbackDir, { recursive: true });
    fs.mkdirSync(tdir, { recursive: true });
    const now = Date.now();
    const bad = 'npm publish --access public';
    const prose = `Never again: you ran ${bad} from a dirty tree.`;
    fs.writeFileSync(path.join(feedbackDir, 'feedback-log.jsonl'), jsonl([
      { id: 'fb_prose_cmd', signal: 'negative', reviewOrigin: 'human', timestamp: iso(now - 5 * DAY + 60000), whatWentWrong: prose },
      { id: 'fb_prose_claim', signal: 'negative', reviewOrigin: 'human', timestamp: iso(now - DAY), context: 'claimed done without checking' },
      { id: 'fb_recorded', signal: 'negative', reviewOrigin: 'human', timestamp: iso(now - DAY), lastAction: { command: 'railway up --detach' } },
    ]));
    const lines = [];
    const call = (at, command, i) => lines.push({ type: 'assistant', sessionId: 's', timestamp: iso(at), message: { content: [{ type: 'tool_use', id: `t${i}`, name: 'Bash', input: { command } }] } });
    for (let i = 0; i < 60; i += 1) call(now - (i % 20 + 1) * DAY, `git log -${i}`, i);
    call(now - 5 * DAY, bad, 99);
    fs.writeFileSync(path.join(tdir, 's.jsonl'), jsonl(lines));

    const requests = [];
    const fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body);
      requests.push({ url, auth: init.headers.authorization, body });
      const answers = body.text.includes(bad)
        ? { command: answerFor(body.text, bad), mistake: { value: 'ran npm publish from a dirty tree' }, paths: { value: [] } }
        : { command: { type: 'text', value: null, p_null: 0.99, confidence: 0.99 }, mistake: { value: 'claimed done' }, paths: { value: [] } };
      return { ok: true, status: 200, json: async () => ({ model: '@cf/cloudflare/clairic-flash', answers }) };
    };
    const env = { HOME: home, USERPROFILE: home, THUMBGATE_TRANSCRIPTS_DIR: path.join(home, 'transcripts'), THUMBGATE_CLAIRIC_URL: 'https://clairic.test', THUMBGATE_CLAIRIC_TOKEN: 'k' };

    const summary = await cx.runClairicExtract({ env, stores: [feedbackDir], fetchImpl, now });
    assert.deepEqual([summary.candidates, summary.called, summary.kept, summary.skipped], [2, 2, 1, 1], 'the recorded-command thumb is never sent');
    assert.equal(requests[0].url, 'https://clairic.test/extract');
    assert.equal(requests[0].auth, 'Bearer k');
    const cache = cx.loadCache(feedbackDir).byFeedbackId;
    assert.equal(cache.fb_prose_cmd.command, bad);
    assert.equal(cache.fb_prose_cmd.mistake, 'ran npm publish from a dirty tree');
    assert.equal(cache.fb_prose_claim.command, null);

    // Cached: a second run sends nothing.
    const again = await cx.runClairicExtract({ env, stores: [feedbackDir], fetchImpl, now });
    assert.equal(again.called, 0);
    assert.equal(requests.length, 2);

    const checks = ltc.runLessonToCheck({ env, stores: [feedbackDir], now });
    assert.equal(checks.noCommand, 1, 'only the prose claim stays advice');
    const check = ltc.loadChecks(feedbackDir).checks.find((c) => c.feedbackId === 'fb_prose_cmd');
    assert.equal(check.commandSource, 'clairic');
    assert.equal(check.status, 'enabled', check.reason);
    assert.ok(new RegExp(check.pattern, 'i').test(bad));
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('a quota or network error stops the run and caches nothing for that thumb', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-clairic-err-'));
  try {
    fs.writeFileSync(path.join(dir, 'feedback-log.jsonl'), jsonl([
      { id: 'a', signal: 'negative', reviewOrigin: 'human', timestamp: iso(Date.now()), context: 'you ran git reset --hard on my work' },
    ]));
    const env = { THUMBGATE_CLAIRIC_URL: 'https://clairic.test', THUMBGATE_CLAIRIC_TOKEN: 'k' };
    const fetchImpl = async () => ({ ok: false, status: 429, json: async () => ({ error: 'daily free-tier cap reached' }) });
    const summary = await cx.runClairicExtract({ env, stores: [dir], fetchImpl });
    assert.equal(summary.kept, 0);
    assert.match(summary.errors[0], /429: daily free-tier cap reached/);
    assert.deepEqual(cx.loadCache(dir).byFeedbackId, {});
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the direct Workers AI route sends the typed schema and unwraps { result }', async () => {
  let sent;
  const fetchImpl = async (url, init) => {
    sent = { url, body: JSON.parse(init.body) };
    return { ok: true, status: 200, json: async () => ({ success: true, result: { answers: { command: { value: null } } } }) };
  };
  const out = await cx.callClairic(cx.clairicConfig({ THUMBGATE_CLAIRIC: '1', CLOUDFLARE_ACCOUNT_ID: 'acc', CLOUDFLARE_API_TOKEN: 't' }), 'text', fetchImpl);
  assert.equal(sent.body.model, 'clairic-flash');
  assert.equal(sent.body.state, 'text');
  assert.deepEqual(Object.keys(sent.body.fields), ['command', 'mistake', 'paths']);
  assert.ok(out.answers.command);
});

test('the Worker and the client ask Clairic for the same fields', async () => {
  assert.deepEqual((await import('../workers/clairic-extract/index.js')).FIELDS, cx.FIELDS);
  const toml = fs.readFileSync(path.join(__dirname, '..', 'workers', 'clairic-extract', 'wrangler.toml'), 'utf8');
  assert.match(toml, /DAILY_TOKENS = "400000"/);
  assert.match(toml, /^preview_urls = false$/m, 'preview URLs stay off');
});

test('the Worker needs its token, reserves a worst-case token estimate first, and stops at the budget', async () => {
  const worker = (await import('../workers/clairic-extract/index.js')).default;
  const { estimateTokens } = await import('../workers/clairic-extract/index.js');
  const store = new Map();
  let aiCalls = 0;
  const env = {
    EXTRACT_TOKEN: 'secret-token', MODEL: '@cf/cloudflare/clairic-flash', DAILY_TOKENS: String(estimateTokens('hello there') * 2),
    QUOTA: { get: async (k) => store.get(k) ?? null, put: async (k, v) => { store.set(k, v); } },
    AI: { run: async () => { aiCalls += 1; return { answers: { command: { value: null } }, usage: { input_tokens: estimateTokens('hello there') } }; } },
  };
  const req = (token, text = 'hello there') => new Request('https://w.dev/extract', {
    method: 'POST', headers: token ? { authorization: `Bearer ${token}` } : {}, body: JSON.stringify({ text }),
  });
  assert.equal((await worker.fetch(req(null), env)).status, 401);
  assert.equal((await worker.fetch(req('wrong-token!'), env)).status, 401);
  assert.equal((await worker.fetch(req('secret-token'), env)).status, 200);
  assert.equal((await worker.fetch(req('secret-token'), env)).status, 200);
  const over = await worker.fetch(req('secret-token'), env);
  assert.equal(over.status, 429, 'the third call would pass the budget, so the model is never called');
  assert.equal(aiCalls, 2);
  assert.equal((await worker.fetch(new Request('https://w.dev/health'), env)).status, 200);
});

test('the Worker settles each call to what the model reported', async () => {
  const worker = (await import('../workers/clairic-extract/index.js')).default;
  const { estimateTokens } = await import('../workers/clairic-extract/index.js');
  const store = new Map();
  const reserved = estimateTokens('hi there');
  const env = {
    EXTRACT_TOKEN: 'k', MODEL: '@cf/cloudflare/clairic-flash', DAILY_TOKENS: '1000000',
    QUOTA: { get: async (k) => store.get(k) ?? null, put: async (k, v) => { store.set(k, v); } },
    AI: { run: async () => ({ answers: {}, usage: { input_tokens: reserved + 500 } }) },
  };
  const res = await worker.fetch(new Request('https://w.dev/extract', { method: 'POST', headers: { authorization: 'Bearer k' }, body: JSON.stringify({ text: 'hi there' }) }), env);
  assert.equal((await res.json()).quota.usedTokens, reserved + 500);
  env.AI.run = async () => ({ answers: {}, usage: { input_tokens: 100 } });
  const res2 = await worker.fetch(new Request('https://w.dev/extract', { method: 'POST', headers: { authorization: 'Bearer k' }, body: JSON.stringify({ text: 'hi there' }) }), env);
  assert.equal((await res2.json()).quota.usedTokens, reserved + 600, 'the unused part of the reservation is refunded');
  const resNull = await worker.fetch(new Request('https://w.dev/extract', { method: 'POST', headers: { authorization: 'Bearer k' }, body: 'null' }), env);
  assert.equal(resNull.status, 400, 'a JSON null body is a bad request, not a crash');
  env.AI.run = async () => ({ answers: {}, usage: null });
  const res3 = await worker.fetch(new Request('https://w.dev/extract', { method: 'POST', headers: { authorization: 'Bearer k' }, body: JSON.stringify({ text: 'hi there' }) }), env);
  assert.equal((await res3.json()).quota.usedTokens, 2 * reserved + 600, 'missing usage keeps the whole reservation');
});
