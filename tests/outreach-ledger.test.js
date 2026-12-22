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


const MSG_HASH = 'b'.repeat(64);
/** Run the gate, passing the latest reservation token for each recipient so re-checks by the test's own sender work. */
const tokens = new Map();
const gate = async (env, args) => {
  const i = args.indexOf('--to');
  const to = i >= 0 ? args[i + 1] : '';
  const extra = [];
  if (args[0] === 'check' && !args.includes('--message-hash')) extra.push('--message-hash', MSG_HASH);
  if (args[0] === 'record' && !args.includes('--message-hash')) extra.push('--message-hash', MSG_HASH);
  if (args[0] === 'record' && !args.includes('--reservation') && tokens.has(to)) extra.push('--reservation', tokens.get(to));
  if (!args.includes('--reservation') && tokens.has(to)) extra.push('--reservation', tokens.get(to));
  const r = await cli(env, [...args, ...extra]);
  const m = r.out.match(/--reservation ([0-9a-f]{16})/);
  if (m) tokens.set(to, m[1]);
  return r;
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

test('seed: synthetic fixture domains, subdomains, and addresses are do-not-contact before any Gmail call', async () => {
  const seed = lib.loadSeed();
  const never = async () => { throw new Error('Gmail must not be called for a do-not-contact recipient'); };
  for (const to of ['alice@dnc-alpha.example.invalid', 'a@news.dnc-alpha.example.invalid', 'Partner <partner-dnc@example.invalid>', 'x@dnc-beta.example.invalid', 'x@app.dnc-beta.example.invalid']) {
    const r = await lib.check(seed, { contacts: [] }, [to], { fetchHistory: never });
    assert.strictEqual(r.code, 2, to);
  }
  const ok = await lib.check(seed, { contacts: [] }, ['x@not-dnc-alpha.example.invalid'], { fetchHistory: async () => [] });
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
  const r = await gate(env, ['check', '--to', 'a@b.example']);
  assert.strictEqual(r.code, 3);
  assert.match(r.out, /no Gmail credentials/);
});

test('the gate reads Gmail itself, including Trash, and allows when nothing is found', async () => {
  await withGate({}, async ({ g, env }) => {
    const r = await gate(env, ['check', '--to', 'new@fresh.example']);
    assert.strictEqual(r.code, 0, r.out);
    assert.ok(g.calls.some((c) => c.trash === 'true' && /in:anywhere/.test(c.q) && /new@fresh\.example/.test(c.q)));
    assert.ok(g.calls.every((c) => c.path === '/token' || c.auth === 'Bearer tok'));
  });
});

test('prior contact: blocks until the exact hash the gate printed is acknowledged; a new message voids it', async () => {
  const threads = { 'ed@pub.example': [{ id: 't1', messages: [msg('m1', { labels: ['TRASH'] })] }] };
  await withGate(threads, async ({ env }) => {
    const first = await gate(env, ['check', '--to', 'ed@pub.example']);
    assert.strictEqual(first.code, 4);
    assert.match(first.out, /\[TRASH\]/);
    const hash = first.out.match(/--ack-history ([0-9a-f]{64})/)[1];
    assert.strictEqual((await gate(env, ['check', '--to', 'ed@pub.example', '--ack-history', 'a'.repeat(64)])).code, 4);
    assert.strictEqual((await gate(env, ['check', '--to', 'ed@pub.example', '--ack-history', 'made-up'])).code, 4);
    assert.strictEqual((await gate(env, ['check', '--to', 'ed@pub.example', '--ack-history', hash])).code, 0);
    threads['ed@pub.example'][0].messages.push(msg('m2', { snippet: 'second one' }));
    assert.strictEqual((await gate(env, ['check', '--to', 'ed@pub.example', '--ack-history', hash])).code, 4, 'old ack must not cover a new message');
  });
});

test('company domain history counts: another person at the same company is prior contact', async () => {
  await withGate({ 'pub.example': [{ id: 't9', messages: [msg('m9', { to: 'someone@pub.example' })] }] }, async ({ env }) => {
    assert.strictEqual((await gate(env, ['check', '--to', 'ed@pub.example'])).code, 4);
  });
});

test('ledger knows a thread Gmail does not return: fail closed', async () => {
  await withGate({}, async ({ env, dir }) => {
    fs.writeFileSync(path.join(dir, 'ledger.json'), JSON.stringify({ contacts: [{ name: 'Ed', addresses: ['ed@pub.example'], messages: [{ thread: 'ghost', date: 'd', direction: 'sent' }] }] }));
    const r = await gate(env, ['check', '--to', 'ed@pub.example']);
    assert.strictEqual(r.code, 3);
    assert.match(r.out, /ghost/);
  });
});

test('OAuth refresh credentials work and a corrupt ledger fails closed', async () => {
  await withGate({}, async ({ g, env, dir }) => {
    const e2 = { ...env, OUTREACH_OAUTH_URL: `${g.base}/token`, OUTREACH_GMAIL_CLIENT_ID: 'i', OUTREACH_GMAIL_CLIENT_SECRET: 's', OUTREACH_GMAIL_REFRESH_TOKEN: 'r' };
    delete e2.OUTREACH_GMAIL_TOKEN;
    assert.strictEqual((await gate(e2, ['check', '--to', 'new@fresh.example'])).code, 0);
    assert.ok(g.calls.some((c) => c.auth === 'Bearer refreshed'));
    fs.writeFileSync(path.join(dir, 'ledger.json'), '{not json');
    assert.strictEqual((await gate(env, ['check', '--to', 'new@fresh.example'])).code, 3);
  });
});

test('record writes each recipient to the working ledger, never the seed, and releases its lock', async () => {
  await withGate({}, async ({ env, dir }) => {
    const r = await gate(env, ['record', '--to', '"Smith, Alice" <alice@example.com>, bob@other.example', '--subject', 'S', '--thread', 'tX', '--sender', 'igor@x', '--summary', 'sent', '--commitment', 'follow up Fri']);
    assert.strictEqual(r.code, 0, r.out);
    const ledger = JSON.parse(fs.readFileSync(path.join(dir, 'ledger.json'), 'utf8'));
    assert.deepStrictEqual(ledger.contacts.map((c) => c.addresses[0]).sort(), ['alice@example.com', 'bob@other.example']);
    assert.deepStrictEqual(ledger.contacts.map((c) => c.domains[0]).sort(), ['example.com', 'other.example']);
    assert.ok(!fs.existsSync(path.join(dir, 'ledger.json.lock')));
    assert.strictEqual((await gate(env, ['record', '--to', '', '--subject', 'S'])).code, 3);
    // No --thread: refused (trail 2586).
    assert.strictEqual((await gate(env, ['record', '--to', 'carol@third.example', '--subject', 'S', '--sender', 'igor@x'])).code, 3);
    // A ledger contact without messages/commitments arrays is repaired, not a crash.
    const legacy = { contacts: [{ name: 'Dee', addresses: ['dee@fourth.example'], domains: [] }] };
    const c = lib.record(legacy, { to: 'dee@fourth.example', subject: 'S', thread: 't9', sender: 'me', summary: 'x', commitment: 'call Mon' });
    assert.strictEqual(c.messages.length, 1);
    assert.deepStrictEqual(c.commitments, ['call Mon']);

  });
});

test('synthetic fixture domain (seed) and subdomains are do-not-contact; bcc and raw address are searched', async () => {
  const seed = lib.loadSeed();
  assert.strictEqual((await lib.check(seed, { contacts: [] }, ['x@mail.dnc-gamma.example.invalid'], { fetchHistory: async () => [] })).code, 2);
  const q = lib.historyQuery('a@corp.example', 'a+tag@corp.example');
  assert.match(q, /bcc:corp\.example/);
  assert.match(q, /to:a\+tag@corp\.example/);
  assert.ok(lib.seedDoNotContact().some((entry) => entry === 'dnc-gamma.example.invalid'));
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
  assert.deepStrictEqual(lib.loadLedger(path.join(tmp, 'definitely-missing-ledger.json')), { contacts: [], reservations: [] });
});

test('review of #6425: a crafted +tag cannot inject Gmail query terms and turn prior contact into ALLOW', async () => {
  const evil = 'a+x)zzqqnomatch(y@corp.example';
  assert.strictEqual(lib.querySafe(evil), false);
  const q = lib.historyQuery('a@corp.example', evil);
  assert.ok(!q.includes('zzqqnomatch'), q);
  assert.match(q, /to:a@corp\.example/);
  await withGate({ 'to:a@corp.example': [{ id: 't1', messages: [msg('m1', { to: 'a@corp.example' })] }] }, async ({ g, env }) => {
    const r = await gate(env, ['check', '--to', evil]);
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
    const r = await gate(env, ['check', '--to', 'big@corp.example']);
    assert.strictEqual(r.code, 4, r.out);
    assert.match(r.out, /showing the newest 100/);
    const hash = (r.out.match(/--ack-history ([0-9a-f]{64})/) || [])[1];
    assert.ok(hash);
    assert.strictEqual((await gate(env, ['check', '--to', 'big@corp.example', '--ack-history', hash])).code, 0);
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
  assert.strictEqual(sentinel.matchesDoNotContact('alice@dnc-alpha.example.invalid', set), true);
  assert.strictEqual(sentinel.matchesDoNotContact('x@mail.dnc-alpha.example.invalid', set), true);
  assert.strictEqual(sentinel.matchesDoNotContact('r@dnc-gamma.example.invalid', set), true);
  assert.strictEqual(sentinel.matchesDoNotContact('someone@example.org', set), false);
});

test('seedDoNotContact rejects non-array domains/addresses instead of splitting strings into characters', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-shape-'));
  const badSeed = path.join(dir, 'bad-seed.json');
  fs.writeFileSync(badSeed, JSON.stringify({ contacts: [{ name: 'bad', doNotContact: true, domains: 'dnc-alpha.example.invalid' }] }));
  assert.throws(() => lib.seedDoNotContact(badSeed), /non-array domains/);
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

// ---- Ported #6358 findings, adapted to the verified-Gmail gate (2026-12-15) ----

const sha = (x) => require('node:crypto').createHash('sha256').update(x).digest('hex');

test('handles: channel-qualified handles and phone numbers normalize; bare or unknown handles fail closed', () => {
  const n = lib.normalizeRecipient;
  assert.strictEqual(n('reddit:u/Some_User'), 'reddit:some_user');
  assert.strictEqual(n('Reddit:@Bob'), 'reddit:bob');
  assert.strictEqual(n('github:@IgorGanapolsky'), 'github:igorganapolsky');
  assert.strictEqual(n('twitter:jack'), 'x:jack');
  assert.strictEqual(n('+1 (555) 000-1111'), 'tel:+15550001111');
  assert.strictEqual(n('5550001111'), 'tel:+15550001111');
  assert.strictEqual(n('tel:+44 20 7946 0958'), 'tel:+442079460958');
  assert.strictEqual(n('Ed <Ed+x@Pub.Example>'), 'ed@pub.example');
  assert.strictEqual(n('bare_handle'), null);
  assert.strictEqual(n('myspace:tom'), null);
});

test('handles: check and record support reddit/github handles and phones without calling Gmail', async () => {
  await withGate({}, async ({ g, env, dir }) => {
    fs.writeFileSync(path.join(dir, 'ledger.json'), JSON.stringify({ contacts: [{ name: 'Blocked redditor', addresses: ['reddit:blocked_user', '+1 555 000 1111'], doNotContact: true, dncReason: 'said stop' }] }));
    assert.strictEqual((await cli(env, ['check', '--to', 'reddit:Blocked_User', '--message-hash', sha('a'), '--channel-history', 'none'])).code, 2);
    assert.strictEqual((await cli(env, ['check', '--to', 'tel:+15550001111', '--message-hash', sha('a'), '--channel-history', 'none'])).code, 2);
    assert.strictEqual((await cli(env, ['check', '--to', 'reddit:new_person', '--message-hash', sha('a')])).code, 3, 'channel history evidence required');
    const ok = await cli(env, ['check', '--to', 'reddit:new_person', '--message-hash', sha('a'), '--channel-history', 'none']);
    assert.strictEqual(ok.code, 0, ok.out);
    assert.strictEqual((await cli(env, ['check', '--to', 'bare_handle', '--message-hash', sha('a')])).code, 3);
    assert.strictEqual(g.calls.length, 0, 'Gmail is not queried for handles');
    const tok = ok.out.match(/--reservation ([0-9a-f]{16})/)[1];
    const rec = await cli(env, ['record', '--reservation', tok, '--to', 'reddit:new_person,github:someone,555-222-3333', '--thread', 'dm-1', '--subject', 'reddit DM', '--sender', 'reddit:igor', '--summary', 'offered help', '--message-hash', sha('a')]);
    assert.strictEqual(rec.code, 0, rec.out);
    const ledger = JSON.parse(fs.readFileSync(path.join(dir, 'ledger.json'), 'utf8'));
    assert.deepStrictEqual(ledger.contacts.map((c) => c.addresses[0]).sort(), ['github:someone', 'reddit:blocked_user', 'reddit:new_person', 'tel:+15552223333']);
    const again = await cli(env, ['check', '--to', 'reddit:new_person', '--message-hash', sha('b'), '--channel-history', 'none']);
    assert.strictEqual(again.code, 4, again.out);
    const hash = again.out.match(/--ack-history ([0-9a-f]{64})/)[1];
    assert.strictEqual((await cli(env, ['check', '--to', 'reddit:new_person', '--message-hash', sha('b'), '--channel-history', 'none', '--ack-history', hash])).code, 0);
    assert.strictEqual((await cli(env, ['check', '--to', 'tel:+15552223333', '--message-hash', sha('b'), '--channel-history', 'none'])).code, 4);
    assert.strictEqual((await cli(env, ['check', '--to', 'x:fresh_one', '--message-hash', sha('b'), '--channel-history', sha('dm thread text')])).code, 4, 'channel history found is prior contact');
  });
});

test('Gmail threads found for a contact not in the ledger are prior contact', async () => {
  await withGate({ 'fresh@nobody.example': [{ id: 'g1', messages: [msg('m1', { to: 'fresh@nobody.example' })] }] }, async ({ env }) => {
    const r = await cli(env, ['check', '--to', 'fresh@nobody.example', '--message-hash', MSG_HASH]);
    assert.strictEqual(r.code, 4, r.out);
    assert.match(r.out, /thread g1/);
  });
});

test('loadLedger initializes missing arrays so record cannot throw after a send; non-array fails closed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outreach-'));
  const f = path.join(dir, 'l.json');
  fs.writeFileSync(f, JSON.stringify({ contacts: [{ name: 'Old', addresses: ['old@x.example'] }] }));
  const l = lib.loadLedger(f);
  assert.deepStrictEqual(l.contacts[0].messages, []);
  assert.deepStrictEqual(l.contacts[0].commitments, []);
  assert.deepStrictEqual(l.reservations, []);
  lib.record(l, { to: 'old@x.example', subject: 'S', thread: 't', sender: 'me@y.example', summary: 'x' });
  assert.strictEqual(l.contacts[0].messages.length, 1);
  fs.writeFileSync(f, JSON.stringify({ contacts: [{ name: 'Bad', messages: 'oops' }] }));
  assert.throws(() => lib.loadLedger(f), /non-array messages/);
});

test('duplicate: the exact message already sent to the contact is blocked (exit 5)', async () => {
  await withGate({}, async ({ env, dir }) => {
    const rec = await cli(env, ['record', '--to', 'dup@x.example', '--thread', 't1', '--subject', 'S', '--sender', 'me@y.example', '--summary', 'pitch', '--message-hash', sha('same pitch')]);
    assert.strictEqual(rec.code, 0, rec.out);
    fs.writeFileSync(path.join(dir, 'ledger.json'), JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(dir, 'ledger.json'), 'utf8')), contacts: JSON.parse(fs.readFileSync(path.join(dir, 'ledger.json'), 'utf8')).contacts.map((c) => ({ ...c, messages: c.messages.map((m) => ({ ...m, thread: '' })) })) }));
    const dup = await cli(env, ['check', '--to', 'dup@x.example', '--message-hash', sha('same pitch')]);
    assert.strictEqual(dup.code, 5, dup.out);
    assert.match(dup.out, /already sent/);
    assert.strictEqual((await cli(env, ['check', '--to', 'dup@x.example'])).code, 3, 'message hash is required');
  });
});

test('record requires --thread and the history fields and --message-hash', async () => {
  await withGate({}, async ({ env }) => {
    const base = ['record', '--to', 'r@x.example', '--thread', 't', '--subject', 'S', '--sender', 'me@y.example', '--summary', 'x', '--message-hash', MSG_HASH];
    for (const flag of ['--thread', '--subject', '--sender', '--summary', '--message-hash']) {
      const args = [...base];
      const i = args.indexOf(flag);
      args.splice(i, 2);
      const r = await cli(env, args);
      assert.strictEqual(r.code, 3, flag);
      assert.match(r.out, new RegExp(flag), flag);
    }
    assert.strictEqual((await cli(env, base)).code, 0);
  });
});

test('reservation spans check to record, blocks another sender, and expires when abandoned', async () => {
  const l = { contacts: [], reservations: [] };
  const now = Date.parse('2026-12-15T12:00:00Z');
  const res = lib.reserve(l, ['new@x.example'], { agent: 'a1', now, ttlMs: 60000 });
  const opts = (extra) => ({ fetchHistory: async () => [], messageHash: MSG_HASH, now: now + 1000, ...extra });
  const other = await lib.check({ contacts: [] }, l, ['new@x.example'], opts({ agent: 'a2' }));
  assert.strictEqual(other.code, 3);
  assert.match(other.reason, /reserved by a1/);
  assert.strictEqual((await lib.check({ contacts: [] }, l, ['new@x.example'], opts({ agent: 'a1' }))).code, 0);
  assert.strictEqual((await lib.check({ contacts: [] }, l, ['new@x.example'], opts({ agent: 'a2', reservation: res.token }))).code, 0);
  assert.strictEqual((await lib.check({ contacts: [] }, l, ['new@x.example'], opts({ agent: 'a2', now: now + 61000 }))).code, 0);

  await withGate({}, async ({ env, dir }) => {
    const a = await cli(env, ['check', '--to', 'res@x.example', '--message-hash', MSG_HASH, '--agent', 'one']);
    assert.strictEqual(a.code, 0, a.out);
    const token = a.out.match(/--reservation ([0-9a-f]{16})/)[1];
    assert.strictEqual((await cli(env, ['check', '--to', 'res@x.example', '--message-hash', MSG_HASH, '--agent', 'two'])).code, 3);
    assert.strictEqual((await cli(env, ['release', '--to', 'res@x.example', '--reservation', token])).code, 0);
    assert.strictEqual((await cli(env, ['check', '--to', 'res@x.example', '--message-hash', MSG_HASH, '--agent', 'two'])).code, 0);
    const two = await cli(env, ['check', '--to', 'res@x.example', '--message-hash', MSG_HASH, '--agent', 'two']);
    const token2 = two.out.match(/--reservation ([0-9a-f]{16})/)[1];
    assert.strictEqual((await cli(env, ['record', '--to', 'res@x.example', '--thread', 't', '--subject', 'S', '--sender', 'me', '--summary', 'x', '--message-hash', MSG_HASH, '--reservation', token2])).code, 0);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'ledger.json'), 'utf8')).reservations, []);
  });
});

test('record on a new email contact stores its company domain (kept from #6425); free mail gets none', async () => {
  const l = { contacts: [] };
  const c = lib.record(l, { to: 'ann@acme.example', subject: 'S', thread: 't7', sender: 'me', summary: 'x' });
  assert.deepStrictEqual(c.domains, ['acme.example']);
  assert.deepStrictEqual(lib.record(l, { to: 'p@gmail.com', subject: 'S', thread: 't8', sender: 'me', summary: 'x' }).domains, []);
  assert.deepStrictEqual(lib.record(l, { to: 'reddit:someone', subject: 'S', thread: 'd', sender: 'me', summary: 'x' }).domains, []);
});

test('lock: concurrent records never drop history, and a dead owner lock is recovered', async () => {
  await withGate({}, async ({ env, dir }) => {
    const { spawn } = require('node:child_process');
    const n = 8;
    const codes = await Promise.all(Array.from({ length: n }, (_, i) => new Promise((resolve) => {
      const p = spawn('node', [SCRIPT, 'record', '--to', 'p' + i + '@x' + i + '.example', '--thread', 't' + i, '--subject', 'S', '--sender', 'me', '--summary', 'x', '--message-hash', MSG_HASH], { env });
      p.on('close', resolve);
    })));
    assert.deepStrictEqual(codes, Array(n).fill(0));
    const ledger = JSON.parse(fs.readFileSync(path.join(dir, 'ledger.json'), 'utf8'));
    assert.strictEqual(ledger.contacts.length, n);
    assert.ok(!fs.existsSync(path.join(dir, 'ledger.json.lock')));

    const lock = path.join(dir, 'ledger.json.lock');
    fs.mkdirSync(lock);
    fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: 2147483000, host: os.hostname() }));
    const past = new Date(Date.now() - 5000);
    fs.utimesSync(lock, past, past);
    const r = await cli(env, ['record', '--to', 'after@x.example', '--thread', 't', '--subject', 'S', '--sender', 'me', '--summary', 'x', '--message-hash', MSG_HASH]);
    assert.strictEqual(r.code, 0, r.out);
  });
});

test('docs: skill holds the procedure with node invocation; AGENTS.md and CLAUDE.md point to it', () => {
  const skill = fs.readFileSync(path.join(__dirname, '..', '.claude', 'skills', 'outreach-do-not-contact', 'SKILL.md'), 'utf8');
  assert.match(skill, /node scripts\/outreach-ledger\.js record/);
  assert.doesNotMatch(skill, /run `outreach-ledger\.js record/);
  assert.match(skill, /duplicate/i);
  for (const f of ['AGENTS.md', 'CLAUDE.md']) {
    const doc = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    assert.match(doc, /\.claude\/skills\/outreach-do-not-contact\/SKILL\.md/, f);
  }
});

// ---- Codex P2 review comments on #6440 ----

test('domain-only ledger contact keeps the missing-Gmail-thread protection', async () => {
  await withGate({}, async ({ env, dir }) => {
    fs.writeFileSync(path.join(dir, 'ledger.json'), JSON.stringify({ contacts: [{ name: 'Pub', domains: ['pub.example'], messages: [{ thread: 'ghost-domain', date: 'd', direction: 'sent' }] }] }));
    const r = await cli(env, ['check', '--to', 'ed@pub.example', '--message-hash', MSG_HASH]);
    assert.strictEqual(r.code, 3, r.out);
    assert.match(r.out, /ghost-domain/);
  });
});

test('lock: a live owner is never broken, however old the lock is', async () => {
  await withGate({}, async ({ env, dir }) => {
    const lock = path.join(dir, 'ledger.json.lock');
    fs.mkdirSync(lock);
    fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, host: os.hostname() }));
    const old = new Date(Date.now() - 20 * 60 * 1000);
    fs.utimesSync(lock, old, old);
    const r = await cli(env, ['record', '--to', 'busy@x.example', '--thread', 't', '--subject', 'S', '--sender', 'me', '--summary', 'x', '--message-hash', MSG_HASH]);
    assert.strictEqual(r.code, 3, r.out);
    assert.match(r.out, /ledger busy/);
    assert.ok(fs.existsSync(lock), 'live owner lock stays');
    fs.rmSync(lock, { recursive: true });
  });
});

test('record releases only the reservation of the supplied token', async () => {
  await withGate({}, async ({ env, dir }) => {
    const f = path.join(dir, 'ledger.json');
    const a = await cli(env, ['check', '--to', 'tok@x.example', '--message-hash', MSG_HASH, '--agent', 'one']);
    const tokenA = a.out.match(/--reservation ([0-9a-f]{16})/)[1];
    // A's reservation expires; B takes a new one.
    const l = JSON.parse(fs.readFileSync(f, 'utf8'));
    l.reservations = l.reservations.map((r) => ({ ...r, expiresAt: new Date(Date.now() - 1000).toISOString() }));
    fs.writeFileSync(f, JSON.stringify(l));
    const b = await cli(env, ['check', '--to', 'tok@x.example', '--message-hash', sha('b send'), '--agent', 'two']);
    assert.strictEqual(b.code, 0, b.out);
    const tokenB = b.out.match(/--reservation ([0-9a-f]{16})/)[1];
    const rec = ['record', '--to', 'tok@x.example', '--thread', 't', '--subject', 'S', '--sender', 'me', '--summary', 'x', '--message-hash', MSG_HASH];
    assert.strictEqual((await cli(env, [...rec, '--reservation', tokenA])).code, 0);
    let after = JSON.parse(fs.readFileSync(f, 'utf8'));
    assert.deepStrictEqual(after.reservations.map((r) => r.token), [tokenB], 'B keeps its reservation');
    assert.strictEqual((await cli(env, ['check', '--to', 'tok@x.example', '--message-hash', sha('c'), '--agent', 'three'])).code, 3);
    assert.strictEqual((await cli(env, [...rec, '--reservation', tokenB])).code, 0);
    after = JSON.parse(fs.readFileSync(f, 'utf8'));
    assert.deepStrictEqual(after.reservations, []);
  });
});

// ---- Codex P2 review comments on #6440 (6fd0a6c9) ----

test('linked contact with email and handle: a recorded DM thread does not block later checks', async () => {
  await withGate({}, async ({ env, dir }) => {
    const f = path.join(dir, 'ledger.json');
    fs.writeFileSync(f, JSON.stringify({ contacts: [{ name: 'Linked', addresses: ['linked@co.example', 'reddit:linked_person'], messages: [], commitments: [] }] }));
    const dm = await cli(env, ['record', '--to', 'reddit:linked_person', '--thread', 'dm-1', '--subject', 'reddit DM', '--sender', 'reddit:igor', '--summary', 'hi', '--message-hash', sha('dm')]);
    assert.strictEqual(dm.code, 0, dm.out);
    const mail = await cli(env, ['check', '--to', 'linked@co.example', '--message-hash', sha('mail')]);
    assert.notStrictEqual(mail.code, 3, mail.out);
    const again = await cli(env, ['check', '--to', 'reddit:linked_person', '--message-hash', sha('dm2'), '--channel-history', 'none', '--agent', 'zz']);
    assert.notStrictEqual(again.code, 3, again.out);
  });
});

test('legacy linked contact: Gmail-shaped thread ids keep the missing-thread protection', async () => {
  await withGate({}, async ({ env, dir }) => {
    fs.writeFileSync(path.join(dir, 'ledger.json'), JSON.stringify({ contacts: [{ name: 'Linked', addresses: ['linked@co.example', 'reddit:linked_person'], messages: [{ thread: '18c0ffee1234abcd', date: 'd', direction: 'sent' }, { thread: 'dm-legacy', date: 'd', direction: 'sent' }] }] }));
    const r = await cli(env, ['check', '--to', 'linked@co.example', '--message-hash', MSG_HASH]);
    assert.strictEqual(r.code, 3, r.out);
    assert.match(r.out, /18c0ffee1234abcd/);
    assert.doesNotMatch(r.out, /dm-legacy/);
  });
});

test('reservations cover a contact\'s known aliases', async () => {
  await withGate({}, async ({ env, dir }) => {
    fs.writeFileSync(path.join(dir, 'ledger.json'), JSON.stringify({ contacts: [{ name: 'Person', addresses: ['reddit:person', 'x:person'], messages: [], commitments: [] }] }));
    const a = await cli(env, ['check', '--to', 'reddit:person', '--message-hash', sha('a'), '--channel-history', 'none', '--agent', 'one']);
    assert.strictEqual(a.code, 0, a.out);
    const b = await cli(env, ['check', '--to', 'x:person', '--message-hash', sha('a'), '--channel-history', 'none', '--agent', 'two']);
    assert.strictEqual(b.code, 3, b.out);
    assert.match(b.out, /reserved by one/);
  });
});

test('linked contact: recorded DMs are shown and hashed for an email-only check', async () => {
  await withGate({}, async ({ env, dir }) => {
    const f = path.join(dir, 'ledger.json');
    fs.writeFileSync(f, JSON.stringify({ contacts: [{ name: 'Linked', addresses: ['linked@co.example', 'reddit:linked_person'], messages: [], commitments: [] }], reservations: [] }));
    const first = await cli(env, ['check', '--to', 'linked@co.example', '--message-hash', sha('m1'), '--agent', 'e1']);
    // no history yet: allowed
    assert.strictEqual(first.code, 0, first.out);
    assert.strictEqual((await cli(env, ['record', '--to', 'reddit:linked_person', '--thread', 'dm-7', '--subject', 'reddit DM', '--sender', 'reddit:igor', '--summary', 'asked about pricing', '--message-hash', sha('dm7')])).code, 0);
    const mail = await cli(env, ['check', '--to', 'linked@co.example', '--message-hash', sha('m2'), '--agent', 'e1']);
    assert.strictEqual(mail.code, 4, mail.out);
    assert.match(mail.out, /asked about pricing/);
    const h1 = mail.out.match(/--ack-history ([0-9a-f]{64})/)[1];
    assert.strictEqual((await cli(env, ['check', '--to', 'linked@co.example', '--message-hash', sha('m2'), '--agent', 'e1', '--ack-history', h1])).code, 0);
    assert.strictEqual((await cli(env, ['record', '--to', 'reddit:linked_person', '--thread', 'dm-8', '--subject', 'reddit DM', '--sender', 'reddit:linked_person', '--summary', 'replied no thanks', '--message-hash', sha('dm8')])).code, 0);
    assert.strictEqual((await cli(env, ['check', '--to', 'linked@co.example', '--message-hash', sha('m3'), '--agent', 'e1', '--ack-history', h1])).code, 4, 'a new DM voids the old acknowledgement');
  });
});

test('do-not-contact covers linked aliases in the seed and ledger before any history lookup', async () => {
  const seed = { contacts: [{ name: 'Publisher', domains: ['pub.example'], doNotContact: true }] };
  const ledger = { contacts: [
    { addresses: ['ed+tag@news.pub.example', 'reddit:editor'] },
    { addresses: ['reddit:editor', '+1 555 000 1234'] },
    { addresses: ['x:other'], doNotContact: true },
    { addresses: ['twitter:other', 'other@co.example'] },
  ] };
  let calls = 0;
  const opts = { messageHash: MSG_HASH, channelHistory: 'none', fetchHistory: async () => { calls++; return []; } };
  for (const to of ['reddit:u/Editor', 'sms:5550001234', 'other@co.example']) {
    assert.strictEqual((await lib.check(seed, ledger, [to], opts)).code, 2, to);
  }
  assert.strictEqual(calls, 0);
  assert.strictEqual((await lib.check(seed, ledger, ['reddit:unrelated'], opts)).code, 0);
});

test('lock: cleanup leaves a replacement owner alone', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'outreach-')), 'ledger.json');
  const owner = path.join(file + '.lock', 'owner.json');
  const replacement = JSON.stringify({ pid: process.pid, host: 'another-host' });
  await lib.withLock(() => fs.writeFileSync(owner, replacement), file);
  assert.strictEqual(fs.readFileSync(owner, 'utf8'), replacement);
});

test('lock: age alone cannot establish that a remote owner is dead', async (t) => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'outreach-')), 'ledger.json');
  const lock = file + '.lock';
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: 5, host: 'another-host' }));
  const old = new Date(Date.now() - 20 * 60 * 1000);
  fs.utimesSync(lock, old, old);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now += 30000);
  await assert.rejects(lib.withLock(() => assert.fail('foreign lock was taken'), file), /ledger busy/);
  assert.ok(fs.existsSync(lock));
});

test('overlapping contacts share duplicate checks, commitments and acknowledgements across aliases', async () => {
  const prior = { name: 'Editor', addresses: ['x:editor'], commitments: ['Follow up in March'], messages: [
    { thread: 'dm-1', summary: 'First introduction', messageHash: MSG_HASH },
  ] };
  // Reverse order forces more than one pass through the address links.
  const seed = { contacts: [{ addresses: ['reddit:editor', 'sms:5550001234'] }] };
  const ledger = { contacts: [prior, { addresses: ['+1 555 000 1234', 'twitter:editor'] }] };
  const check = (messageHash, ackHistory) => lib.check(seed, ledger, ['reddit:editor'], { channelHistory: 'none', messageHash, ackHistory });
  assert.strictEqual((await check(MSG_HASH)).code, 5);
  const next = await check(sha('follow up'));
  assert.strictEqual(next.code, 4);
  assert.match(next.reason, /First introduction/);
  assert.match(next.reason, /Follow up in March/);
  const ack = next.reason.match(/--ack-history ([0-9a-f]{64})/)[1];
  const allowed = await check(sha('follow up'), ack);
  assert.strictEqual(allowed.code, 0);
  assert.deepStrictEqual(allowed.keys, ['reddit:editor']);
  prior.messages.push({ thread: 'dm-2', summary: 'Later reply' });
  assert.strictEqual((await check(sha('follow up'), ack)).code, 4);
  const other = await lib.check(seed, ledger, ['reddit:other'], { channelHistory: 'none', messageHash: MSG_HASH });
  assert.strictEqual(other.code, 0);
});

test('handle and phone checks verify linked email threads without changing the recipients', async () => {
  const inbox = 'ed+news@pub.example';
  const ledger = { contacts: [
    { addresses: [inbox], messages: [{ thread: 'm-prior', to: 'ed@pub.example', summary: 'Already asked' }] },
    { addresses: ['reddit:editor', 'sms:5550001234', inbox] },
  ] };
  const calls = [];
  const fetchHistory = async (key, raw) => {
    calls.push([key, raw]);
    return [{ id: 'm-prior', messages: [] }];
  };
  const check = (to, extra) => lib.check({ contacts: [] }, ledger, [to], {
    messageHash: MSG_HASH, channelHistory: 'none', fetchHistory, ...extra,
  });
  const prior = await check('reddit:editor');
  assert.strictEqual(prior.code, 4, prior.reason);
  assert.deepStrictEqual(calls, [['ed@pub.example', inbox]]);
  const ackHistory = prior.reason.match(/--ack-history ([0-9a-f]{64})/)[1];
  const allowed = await check('reddit:editor', { ackHistory });
  assert.strictEqual(allowed.code, 0);
  assert.deepStrictEqual(allowed.keys, ['reddit:editor']);
  assert.strictEqual((await check('sms:5550001234')).code, 4);
  const gone = await check('sms:5550001234', { fetchHistory: async () => [] });
  assert.strictEqual(gone.code, 3);
  assert.match(gone.reason, /m-prior/);
  assert.strictEqual((await check('reddit:editor', { fetchHistory: async () => { throw new Error('offline'); } })).code, 3);
});

test('an off-email check reads Gmail only when it must verify a recorded mail thread', async () => {
  const c = { addresses: ['ed@pub.example', 'reddit:editor'], messages: [{ thread: 'dm-1', to: 'reddit:editor' }] };
  const check = () => lib.check({ contacts: [] }, { contacts: [c] }, ['reddit:editor'], {
    messageHash: MSG_HASH, channelHistory: 'none', fetchHistory: async () => { throw new Error('unexpected'); },
  });
  assert.strictEqual((await check()).code, 4);
  c.messages.push({ thread: '18c0ffee1234abcd' });
  assert.match((await check()).reason, /unexpected/);
});
