'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const lib = require('../scripts/outreach-ledger');
const SCRIPT = path.join(__dirname, '..', 'scripts', 'outreach-ledger.js');
const run = promisify(execFile);

/** Minimal fake Gmail: threads keyed by a search term found in the query. */
function fakeGmail(threadsByTerm) {
  const calls = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    calls.push({ path: url.pathname, q: url.searchParams.get('q'), trash: url.searchParams.get('includeSpamTrash'), auth: req.headers.authorization });
    res.setHeader('content-type', 'application/json');
    if (url.pathname === '/token') return res.end(JSON.stringify({ access_token: 'refreshed' }));
    if (url.pathname === '/gmail/v1/users/me/threads') {
      const q = url.searchParams.get('q') || '';
      const ids = Object.entries(threadsByTerm).filter(([term]) => q.includes(term)).flatMap(([, ts]) => ts.map((t) => ({ id: t.id })));
      return res.end(JSON.stringify({ threads: ids }));
    }
    const m = url.pathname.match(/threads\/(.+)$/);
    const t = Object.values(threadsByTerm).flat().find((x) => x.id === decodeURIComponent(m[1]));
    return res.end(JSON.stringify({ id: t.id, messages: t.messages }));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, calls, base: `http://127.0.0.1:${server.address().port}` })));
}

const msg = (id, extra = {}) => ({
  id, internalDate: '1765800000000', labelIds: extra.labels || ['SENT'], snippet: extra.snippet || 'hello',
  payload: { headers: [{ name: 'From', value: 'igor@igorganapolsky.com' }, { name: 'To', value: extra.to || 'ed@pub.example' }, { name: 'Subject', value: extra.subject || 'Essay' }] },
});

async function withGate(threadsByTerm, fn) {
  const g = await fakeGmail(threadsByTerm);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outreach-'));
  const env = { ...process.env, OUTREACH_GMAIL_BASE: g.base, OUTREACH_GMAIL_TOKEN: 'tok', OUTREACH_LEDGER: path.join(dir, 'ledger.json') };
  try { return await fn({ g, dir, env }); } finally { g.server.close(); }
}

const cli = async (env, args) => {
  try {
    const { stdout } = await run('node', [SCRIPT, ...args], { env });
    return { code: 0, out: stdout };
  } catch (e) { return { code: e.code, out: `${e.stdout}${e.stderr}` }; }
};

test('normalizeAddress: display names, tags, quoted brackets, comments, ambiguity, gmail variants', () => {
  const n = lib.normalizeAddress;
  assert.strictEqual(n('Ed <Ed+tag@Pub.Example>'), 'ed@pub.example');
  assert.strictEqual(n('"Editor <press@safe.example>" <ed@pub.example>'), 'ed@pub.example');
  assert.strictEqual(n('<a@x.example> <b@y.example>'), null);
  assert.strictEqual(n('ed@pub.example (Editor)'), null);
  assert.strictEqual(n('nope'), null);
  assert.strictEqual(n('First.Last+x@googlemail.com'), 'firstlast@gmail.com');
  assert.strictEqual(n('first.last@corp.example'), 'first.last@corp.example');
});

test('splitRecipients keeps commas and escaped quotes inside display names', () => {
  assert.deepStrictEqual(lib.splitRecipients('"Smith, Alice" <alice@example.com>, bob@example.com'), ['"Smith, Alice" <alice@example.com>', 'bob@example.com']);
  assert.deepStrictEqual(lib.splitRecipients('"Alice \\" Smith" <alice@example.com>, ed@pub.example'), ['"Alice \\" Smith" <alice@example.com>', 'ed@pub.example']);
});

test('seed: Byron, his subdomains, OpenAI Partner Support and marblism are do-not-contact before any Gmail call', async () => {
  const seed = lib.loadSeed();
  const never = async () => { throw new Error('Gmail must not be called for a do-not-contact recipient'); };
  for (const to of ['byron@securitist.com', 'a@news.securitist.com', 'Joey <partnersupport@openai.com>', 'x@marblism.com', 'x@app.marblism.com']) {
    const r = await lib.check(seed, { contacts: [] }, [to], { fetchHistory: never });
    assert.strictEqual(r.code, 2, to);
  }
  const ok = await lib.check(seed, { contacts: [] }, ['x@notsecuritist.com'], { fetchHistory: async () => [] });
  assert.strictEqual(ok.code, 0);
  const free = await lib.check({ contacts: [] }, { contacts: [{ name: 'x', domains: ['gmail.com'], doNotContact: true }] }, ['someone@gmail.com'], { fetchHistory: async () => [] });
  assert.strictEqual(free.code, 0, 'free-mail domains are never matched as a whole');
});

test('fail closed: empty recipients, unparseable recipient, no Gmail credentials, API error', async () => {
  const seed = { contacts: [] };
  const empty = { contacts: [] };
  assert.strictEqual((await lib.check(seed, empty, [], {})).code, 3);
  assert.strictEqual((await lib.check(seed, empty, ['not an address'], {})).code, 3);
  const boom = await lib.check(seed, empty, ['a@b.example'], { fetchHistory: async () => { throw new Error('HTTP 401'); } });
  assert.strictEqual(boom.code, 3);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outreach-'));
  const env = { ...process.env, OUTREACH_LEDGER: path.join(dir, 'l.json') };
  for (const k of Object.keys(env)) if (k.startsWith('OUTREACH_GMAIL')) delete env[k];
  const r = await cli(env, ['check', '--to', 'a@b.example']);
  assert.strictEqual(r.code, 3);
  assert.match(r.out, /no Gmail credentials/);
});

test('the gate reads Gmail itself, including Trash, and allows when nothing is found', async () => {
  await withGate({}, async ({ g, env }) => {
    const r = await cli(env, ['check', '--to', 'new@fresh.example']);
    assert.strictEqual(r.code, 0, r.out);
    assert.ok(g.calls.some((c) => c.trash === 'true' && /in:anywhere/.test(c.q) && /new@fresh\.example/.test(c.q)));
    assert.ok(g.calls.every((c) => c.path === '/token' || c.auth === 'Bearer tok'));
  });
});

test('prior contact: blocks until the exact hash the gate printed is acknowledged; a new message voids it', async () => {
  const threads = { 'ed@pub.example': [{ id: 't1', messages: [msg('m1', { labels: ['TRASH'] })] }] };
  await withGate(threads, async ({ env }) => {
    const first = await cli(env, ['check', '--to', 'ed@pub.example']);
    assert.strictEqual(first.code, 4);
    assert.match(first.out, /\[TRASH\]/);
    const hash = first.out.match(/--ack-history ([0-9a-f]{64})/)[1];
    assert.strictEqual((await cli(env, ['check', '--to', 'ed@pub.example', '--ack-history', 'a'.repeat(64)])).code, 4);
    assert.strictEqual((await cli(env, ['check', '--to', 'ed@pub.example', '--ack-history', 'made-up'])).code, 4);
    assert.strictEqual((await cli(env, ['check', '--to', 'ed@pub.example', '--ack-history', hash])).code, 0);
    threads['ed@pub.example'][0].messages.push(msg('m2', { snippet: 'second one' }));
    assert.strictEqual((await cli(env, ['check', '--to', 'ed@pub.example', '--ack-history', hash])).code, 4, 'old ack must not cover a new message');
  });
});

test('company domain history counts: another person at the same company is prior contact', async () => {
  await withGate({ 'pub.example': [{ id: 't9', messages: [msg('m9', { to: 'someone@pub.example' })] }] }, async ({ env }) => {
    assert.strictEqual((await cli(env, ['check', '--to', 'ed@pub.example'])).code, 4);
  });
});

test('ledger knows a thread Gmail does not return: fail closed', async () => {
  await withGate({}, async ({ env, dir }) => {
    fs.writeFileSync(path.join(dir, 'ledger.json'), JSON.stringify({ contacts: [{ name: 'Ed', addresses: ['ed@pub.example'], messages: [{ thread: 'ghost', date: 'd', direction: 'sent' }] }] }));
    const r = await cli(env, ['check', '--to', 'ed@pub.example']);
    assert.strictEqual(r.code, 3);
    assert.match(r.out, /ghost/);
  });
});

test('OAuth refresh credentials work and a corrupt ledger fails closed', async () => {
  await withGate({}, async ({ g, env, dir }) => {
    const e2 = { ...env, OUTREACH_OAUTH_URL: `${g.base}/token`, OUTREACH_GMAIL_CLIENT_ID: 'i', OUTREACH_GMAIL_CLIENT_SECRET: 's', OUTREACH_GMAIL_REFRESH_TOKEN: 'r' };
    delete e2.OUTREACH_GMAIL_TOKEN;
    assert.strictEqual((await cli(e2, ['check', '--to', 'new@fresh.example'])).code, 0);
    assert.ok(g.calls.some((c) => c.auth === 'Bearer refreshed'));
    fs.writeFileSync(path.join(dir, 'ledger.json'), '{not json');
    assert.strictEqual((await cli(env, ['check', '--to', 'new@fresh.example'])).code, 3);
  });
});

test('record writes each recipient to the working ledger, never the seed, and releases its lock', async () => {
  await withGate({}, async ({ env, dir }) => {
    const r = await cli(env, ['record', '--to', '"Smith, Alice" <alice@example.com>, bob@other.example', '--subject', 'S', '--thread', 'tX', '--sender', 'igor@x', '--summary', 'sent', '--commitment', 'follow up Fri']);
    assert.strictEqual(r.code, 0, r.out);
    const ledger = JSON.parse(fs.readFileSync(path.join(dir, 'ledger.json'), 'utf8'));
    assert.deepStrictEqual(ledger.contacts.map((c) => c.addresses[0]).sort(), ['alice@example.com', 'bob@other.example']);
    assert.deepStrictEqual(ledger.contacts.map((c) => c.domains[0]).sort(), ['example.com', 'other.example']);
    assert.ok(!fs.existsSync(path.join(dir, 'ledger.json.lock')));
    assert.strictEqual((await cli(env, ['record', '--to', '', '--subject', 'S'])).code, 3);
    // No --thread: refused (trail 2586).
    assert.strictEqual((await cli(env, ['record', '--to', 'carol@third.example', '--subject', 'S', '--sender', 'igor@x'])).code, 3);
    // A ledger contact without messages/commitments arrays is repaired, not a crash.
    const legacy = { contacts: [{ name: 'Dee', addresses: ['dee@fourth.example'], domains: [] }] };
    const c = lib.record(legacy, { to: 'dee@fourth.example', subject: 'S', thread: 't9', commitment: 'call Mon' });
    assert.strictEqual(c.messages.length, 1);
    assert.deepStrictEqual(c.commitments, ['call Mon']);
  });
});

test('whsproperty.com (seed) and subdomains are do-not-contact; bcc and raw address are searched', async () => {
  const seed = lib.loadSeed();
  assert.strictEqual((await lib.check(seed, { contacts: [] }, ['x@mail.whsproperty.com'], { fetchHistory: async () => [] })).code, 2);
  const q = lib.historyQuery('a@corp.example', 'a+tag@corp.example');
  assert.match(q, /bcc:corp\.example/);
  assert.match(q, /to:a\+tag@corp\.example/);
  assert.deepStrictEqual(lib.seedDoNotContact().includes('whsproperty.com'), true);
});

test('default ledger path: env override, then a writable shared folder, else the home dir (exact paths)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outreach-path-'));
  const home = path.join(tmp, 'home');
  assert.strictEqual(lib.ledgerPath({ env: { OUTREACH_LEDGER: '/x/l.json' }, shared: path.join(tmp, 'shared', 'ledger.json'), home }), '/x/l.json');
  // No shared folder on this box: the home dir.
  assert.strictEqual(lib.ledgerPath({ env: {}, shared: path.join(tmp, 'missing', 'ledger.json'), home }), path.join(home, '.thumbgate', 'outreach-ledger.json'));
  // A writable shared folder (no ledger yet): the shared ledger.
  fs.mkdirSync(path.join(tmp, 'shared'));
  assert.strictEqual(lib.ledgerPath({ env: {}, shared: path.join(tmp, 'shared', 'ledger.json'), home }), path.join(tmp, 'shared', 'ledger.json'));
  assert.deepStrictEqual(lib.loadLedger(path.join(tmp, 'definitely-missing-ledger.json')), { contacts: [] });
});

test('review of #6425: a crafted +tag cannot inject Gmail query terms and turn prior contact into ALLOW', async () => {
  const evil = 'a+x)zzqqnomatch(y@corp.example';
  assert.strictEqual(lib.querySafe(evil), false);
  const q = lib.historyQuery('a@corp.example', evil);
  assert.ok(!q.includes('zzqqnomatch'), q);
  assert.match(q, /to:a@corp\.example/);
  await withGate({ 'to:a@corp.example': [{ id: 't1', messages: [msg('m1', { to: 'a@corp.example' })] }] }, async ({ g, env }) => {
    const r = await cli(env, ['check', '--to', evil]);
    assert.strictEqual(r.code, 4, r.out);
    assert.ok(g.calls.every((c) => !String(c.q || '').includes('zzqqnomatch')));
  });
  // A normalized mailbox that is not query-safe fails closed instead of being searched.
  const r2 = await lib.check({ contacts: [] }, { contacts: [] }, ['a{b@corp.example'], { fetchHistory: async (addr, raw) => { lib.historyQuery(addr, raw); return []; } });
  assert.strictEqual(r2.code, 3, r2.reason);
});

test('review of #6425: more than 100 threads is capped to the newest 100 and still blocks until acknowledged', async () => {
  const many = Array.from({ length: 150 }, (_, i) => ({ id: 't' + String(i).padStart(3, '0'), messages: [msg('m' + i, { to: 'big@corp.example' })] }));
  await withGate({ 'to:big@corp.example': many }, async ({ env }) => {
    const r = await cli(env, ['check', '--to', 'big@corp.example']);
    assert.strictEqual(r.code, 4, r.out);
    assert.match(r.out, /showing the newest 100/);
    const hash = (r.out.match(/--ack-history ([0-9a-f]{64})/) || [])[1];
    assert.ok(hash);
    assert.strictEqual((await cli(env, ['check', '--to', 'big@corp.example', '--ack-history', hash])).code, 0);
  });
});

test('review of #6425: a flag with no value fails closed and never swallows the next flag', async () => {
  assert.deepStrictEqual(lib.parseArgs(['check', '--ack-history', '--to', 'a@b.example']), { _: ['check'], 'ack-history': true, to: 'a@b.example' });
  const r = await cli({ ...process.env, OUTREACH_GMAIL_TOKEN: '' }, ['check', '--to', 'a@b.example', '--ack-history']);
  assert.strictEqual(r.code, 3);
  assert.match(r.out, /--ack-history needs a value/);
});

test('inbox sentinel honors the seed do-not-contact floor, subdomains included', () => {
  const sentinel = require('../scripts/thumbgate-inbox-sentinel');
  const set = sentinel.normalizeDoNotContactSet([]);
  assert.strictEqual(sentinel.matchesDoNotContact('byron@securitist.com', set), true);
  assert.strictEqual(sentinel.matchesDoNotContact('x@mail.securitist.com', set), true);
  assert.strictEqual(sentinel.matchesDoNotContact('r@whsproperty.com', set), true);
  assert.strictEqual(sentinel.matchesDoNotContact('someone@example.org', set), false);
});

test('inbox sentinel: an unreadable do-not-contact file fails closed (trail 2618)', () => {
  const sentinel = require('../scripts/thumbgate-inbox-sentinel');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-dnc-'));
  fs.writeFileSync(path.join(dir, 'do-not-contact.json'), '{not json');
  const set = sentinel.normalizeDoNotContactSet([], dir);
  assert.strictEqual(sentinel.matchesDoNotContact('someone@example.org', set), true);
  fs.writeFileSync(path.join(dir, 'do-not-contact.json'), JSON.stringify(['x@y.example']));
  const ok = sentinel.normalizeDoNotContactSet([], dir);
  assert.strictEqual(sentinel.matchesDoNotContact('someone@example.org', ok), false);
  assert.strictEqual(sentinel.matchesDoNotContact('x@y.example', ok), true);
});

test('history exposes decoded multipart bodies, not only snippets', async () => {
  const b64 = (t) => Buffer.from(t).toString('base64url');
  const payload = { mimeType: 'multipart/alternative', headers: [], parts: [{ mimeType: 'text/plain', body: { data: b64('Please do not email me again; I promised Friday.') } }, { mimeType: 'text/html', body: { data: b64('<p>html</p>') } }] };
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url.includes('/threads?')) return res.end(JSON.stringify({ threads: [{ id: 't1' }] }));
    res.end(JSON.stringify({ id: 't1', messages: [{ id: 'm1', internalDate: '1765800000000', labelIds: ['TRASH'], snippet: 'Please do', payload }] }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  process.env.OUTREACH_GMAIL_BASE = `http://127.0.0.1:${server.address().port}`;
  try {
    const t = await lib.fetchHistory('a@b.example', 'tok', 'a@b.example');
    assert.match(t[0].messages[0].body, /do not email me again; I promised Friday/);
  } finally { delete process.env.OUTREACH_GMAIL_BASE; server.close(); }
});
