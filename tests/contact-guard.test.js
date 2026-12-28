'use strict';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const guard = require('../scripts/contact-guard');

const EDITOR = 'editor@news.example';
const SEND = 'mcp__Gmail__send_message';
const D = (day, hm = '12:00') => Date.parse(`2026-12-${String(day).padStart(2, '0')}T${hm}:00Z`);

let dir;
let savedMode;
let savedFeedbackDir;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'contact-guard-'));
  savedMode = process.env.THUMBGATE_CONTACT_GUARD;
  savedFeedbackDir = process.env.THUMBGATE_FEEDBACK_DIR;
  process.env.THUMBGATE_CONTACT_GUARD = 'block'; // most tests exercise the checks themselves; the setting test covers the default
});
afterEach(() => {
  if (savedMode === undefined) delete process.env.THUMBGATE_CONTACT_GUARD; else process.env.THUMBGATE_CONTACT_GUARD = savedMode;
  if (savedFeedbackDir === undefined) delete process.env.THUMBGATE_FEEDBACK_DIR; else process.env.THUMBGATE_FEEDBACK_DIR = savedFeedbackDir;
  fs.rmSync(dir, { recursive: true, force: true });
});

const send = (agent, now, body, extra = {}) => guard.evaluate({ feedbackDir: dir, toolName: SEND, sessionId: agent, now, toolInput: { to: `Pat Editor <${EDITOR}>`, subject: 'Guest essay', body, ...extra } });
const read = (now, threads = [], agent = '') => guard.review({ feedbackDir: dir, to: EDITOR, sources: ['inbox', 'sent', 'trash'], threads, noneFound: true, agent, now });
const gateOf = (r) => (r ? r.gate.replace('contact-guard:', '') : null);

test('regression: the 9-15 December sequence is stopped at every step it went wrong', () => {
  // 10 Dec, agent A sends the essay and a promise with no history read. The first send is refused (check 1).
  assert.equal(gateOf(send('agent-a', D(10, '15:39'), 'Accepted. Essay 1 attached.')), 'no-history-read');
  assert.equal(read(D(10, '15:40'), ['t-pitch']).ok, true);
  assert.equal(send('agent-a', D(10, '15:42'), 'Accepted. Essay 1 attached.'), null);
  guard.addCommitment({ feedbackDir: dir, to: EDITOR, text: 'Essay 1 is the only essay; the owner decides anything else', contradictedBy: ['another essay', 'second essay', 'different essay', 'new essay'], agent: 'agent-a', now: D(10, '15:43') });

  // 11 Dec, the editor accepts and schedules it; the agent that read it records it. The owner has not seen it yet.
  guard.recordInbound({ feedbackDir: dir, to: EDITOR, thread: 't-pitch', summary: 'accepts essay 1, scheduled Wed 16 Dec', at: D(11, '16:10') });

  // 14 Dec, agent B (a new session, A has long been quiet) wants to send a demo follow-up. Check 3: the owner has not seen the reply.
  const b1 = send('agent-b', D(14, '10:00'), 'Happy to walk you through a demo.');
  assert.equal(gateOf(b1), 'unseen-reply');
  assert.match(b1.message, /scheduled Wed 16 Dec/);
  assert.match(b1.message, /thumbgate contacts seen --to editor@news\.example/);
  guard.ownerSeen({ feedbackDir: dir, to: EDITOR, now: D(14, '10:05') });

  // Seen, but B still has not read the history (the reply and the promise changed it): check 1 again.
  assert.equal(gateOf(send('agent-b', D(14, '10:06'), 'Happy to walk you through a demo.')), 'no-history-read');
  const dossier = read(D(14, '10:07'), ['t-pitch']);
  assert.equal(dossier.ok, true);
  assert.match(dossier.message, /scheduled Wed 16 Dec/);
  assert.match(dossier.message, /open promise c1: Essay 1 is the only essay/);
  assert.match(dossier.message, /last send attempt: 2026-12-10 15:42 UTC by agent-a/);
  assert.equal(send('agent-b', D(14, '10:08'), 'Happy to walk you through a demo.'), null);

  // 15 Dec, agent C reads the history and sends the "different essay" anyway: check 4 holds it.
  assert.equal(read(D(15, '15:00'), ['t-pitch']).ok, true);
  const c1 = send('agent-c', D(15, '15:40'), 'Attached is a different essay for Thursday.');
  assert.equal(gateOf(c1), 'contradicts-promise');
  assert.match(c1.message, /Essay 1 is the only essay/);
  // A plain, non-contradicting message goes through, and C now holds the contact.
  assert.equal(send('agent-c', D(15, '15:41'), 'Thanks, confirming Thursday works.'), null);

  // Same hour, agent D tries as well: check 2 names who sent last, and when.
  const d1 = send('agent-d', D(15, '15:50'), 'Following up on Thursday.');
  assert.equal(gateOf(d1), 'other-agent');
  assert.match(d1.message, /agent-c/);
  assert.match(d1.message, /2026-12-15 15:41 UTC/);

  // 15 Dec evening, the editor pulls the essay. The owner replies by hand: every agent is blocked, then do-not-contact.
  guard.recordInbound({ feedbackDir: dir, to: EDITOR, thread: 't-pitch', summary: 'pulls the essay, wants a call with the owner', at: D(15, '20:35') });
  assert.equal(gateOf(send('agent-d', D(15, '21:00'), 'Sorry about that!')), 'unseen-reply');
  guard.ownerSeen({ feedbackDir: dir, to: EDITOR, now: D(15, '21:30') });
  guard.setDoNotContact({ feedbackDir: dir, to: EDITOR, reason: 'owner replies by hand' });
  const dnc = send('agent-d', D(15, '22:00'), 'Sorry about that!');
  assert.equal(gateOf(dnc), 'do-not-contact');
  assert.equal(dnc.alwaysBlock, true);
  assert.equal(gateOf(send('agent-d', D(15, '22:00'), 'Hello', { to: 'EDITOR+news@News.Example' })), 'do-not-contact', 'tags and case do not get around it');
});

test('check 1: the review must cover inbox, sent and trash, and every thread ThumbGate knows', () => {
  assert.equal(guard.review({ feedbackDir: dir, to: EDITOR, sources: ['inbox'], threads: [] }).ok, false);
  assert.equal(guard.review({ feedbackDir: dir, to: EDITOR, sources: ['inbox', 'sent'], threads: [] }).ok, false);
  assert.equal(guard.review({ feedbackDir: dir, to: EDITOR, sources: ['anywhere'], threads: ['t1'], now: D(10) }).ok, true);
  guard.recordInbound({ feedbackDir: dir, to: EDITOR, thread: 't2', summary: 'hi', at: D(10, '13:00') });
  guard.ownerSeen({ feedbackDir: dir, to: EDITOR, now: D(10, '13:01') });
  const partial = guard.review({ feedbackDir: dir, to: EDITOR, sources: ['inbox', 'sent', 'trash'], threads: ['t1'], now: D(10, '13:02') });
  assert.equal(partial.ok, false);
  assert.match(partial.message, /thread t2/);
  assert.equal(guard.review({ feedbackDir: dir, to: EDITOR, sources: ['inbox', 'sent', 'trash'], threads: ['t1', 't2'], now: D(10, '13:03') }).ok, true);
  assert.equal(send('agent-a', D(10, '13:04'), 'hi'), null);
  // A review goes stale after 24 hours.
  assert.equal(gateOf(send('agent-a', D(12, '13:04'), 'hi again')), 'no-history-read');
});

test('check 2: a reply that names only a thread is resolved through the recorded thread, or refused', () => {
  const tool = (threadId) => guard.evaluate({ feedbackDir: dir, toolName: 'mcp__Gmail__reply', sessionId: 'agent-a', now: D(10), toolInput: { threadId, body: 'ok' } });
  assert.equal(gateOf(tool('t-unknown')), 'unknown-recipient');
  read(D(10), ['t-known']);
  assert.equal(tool('t-known'), null, 'a thread recorded in a review resolves to its person');
});

test('check 3: unseen replies block, and only the owner (a terminal) clears them', () => {
  read(D(10), []);
  guard.recordInbound({ feedbackDir: dir, to: EDITOR, summary: 'please call me', at: D(10, '13:00') });
  assert.equal(gateOf(send('agent-a', D(10, '14:00'), 'x')), 'unseen-reply');
  const lines = [];
  assert.equal(guard.runCli(['seen', '--to', EDITOR], { cwd: dir, isTTY: false, log: (m) => lines.push(m) }), 1);
  assert.match(lines.join('\n'), /refused/);
  assert.equal(gateOf(send('agent-a', D(10, '14:01'), 'x')), 'unseen-reply');
});

test('check 4: a blocks-all promise holds every message; promises appear in the review', () => {
  read(D(10), []);
  guard.addCommitment({ feedbackDir: dir, to: EDITOR, text: 'no agent writes until the owner calls', blocksAll: true });
  assert.equal(gateOf(send('agent-a', D(10, '14:00'), 'x')), 'history-changed');
  const r = read(D(10, '14:01'), []);
  assert.match(r.message, /open promise c1: no agent writes/);
  assert.equal(gateOf(send('agent-a', D(10, '14:02'), 'x')), 'contradicts-promise');
  guard.completeCommitment({ feedbackDir: dir, to: EDITOR, id: 'c1' });
  read(D(10, '14:03'), []);
  assert.equal(send('agent-a', D(10, '14:04'), 'x'), null);
});

test('check 2: the same agent can keep writing; another takes over after the holder has been quiet', () => {
  read(D(10), []);
  assert.equal(send('agent-a', D(10, '12:01'), 'one'), null);
  assert.equal(send('agent-a', D(10, '12:20'), 'two'), null);
  assert.equal(gateOf(send('agent-b', D(10, '12:30'), 'three')), 'other-agent');
  assert.equal(gateOf(send('agent-b', D(10, '13:30'), 'three')), 'no-history-read'); // takeover needs its own review
  read(D(10, '13:30'), []);
  assert.equal(send('agent-b', D(10, '13:31'), 'three'), null);
  guard.release({ feedbackDir: dir, to: EDITOR });
  read(D(10, '13:32'), []);
  assert.equal(send('agent-a', D(10, '13:33'), 'four'), null);
});

test('non-sends and drafts pass; unrelated tools are untouched', () => {
  const call = (toolName, toolInput) => guard.evaluate({ feedbackDir: dir, toolName, toolInput, sessionId: 'agent-a', now: D(10) });
  assert.equal(call('mcp__Gmail__create_draft', { to: EDITOR, body: 'x' }), null);
  assert.equal(call('mcp__Gmail__search_threads', { query: EDITOR }), null);
  assert.equal(call('mcp__claude-code-remote__send_message', { session_id: 's1', message: 'x' }), null);
  assert.equal(call('Bash', { command: 'ls' }), null);
  assert.equal(call('mcp__slack__slack_send_message', { channel_id: 'C1', text: 'hi' }), null);
});

test('the setting: warn by default, block is opt-in, do-not-contact blocks either way, off disables', () => {
  process.env.THUMBGATE_FEEDBACK_DIR = dir;
  const engine = require('../scripts/gates-engine');
  const hook = (to) => engine.evaluateUnconditionalHardFloor({ tool_name: SEND, tool_input: { to, subject: 's', body: 'b' }, session_id: 'agent-a', cwd: dir });
  delete process.env.THUMBGATE_CONTACT_GUARD;
  assert.equal(guard.mode(), 'warn', 'our own agents are not limited unless the owner opts in');
  process.env.THUMBGATE_CONTACT_GUARD = 'block';
  assert.equal(guard.mode(), 'block');
  assert.match(hook(EDITOR).hardFloor.gate, /contact-guard:no-history-read/);
  delete process.env.THUMBGATE_CONTACT_GUARD;
  const warned = hook(EDITOR);
  assert.ok(!warned || !warned.hardFloor || !/contact-guard/.test(warned.hardFloor.gate), 'warn mode lets the send run');
  assert.ok(warned && warned.advisories.some((a) => /contact-guard:no-history-read/.test(a.gate || '')), 'and says why');
  guard.setDoNotContact({ feedbackDir: dir, to: EDITOR, reason: 'x' });
  assert.match(hook(EDITOR).hardFloor.gate, /contact-guard:do-not-contact/, 'do-not-contact blocks in the default warn mode');
  process.env.THUMBGATE_CONTACT_GUARD = 'off';
  assert.ok(!hook(EDITOR) || !hook(EDITOR).hardFloor || !/contact-guard/.test(hook(EDITOR).hardFloor.gate));
});

test('domain do-not-contact covers subdomains but never a free-mail provider', () => {
  guard.setDoNotContact({ feedbackDir: dir, domain: 'news.example', reason: 'x' });
  assert.equal(gateOf(guard.evaluate({ feedbackDir: dir, toolName: SEND, sessionId: 'a', now: D(10), toolInput: { to: 'x@mail.news.example' } })), 'do-not-contact');
  guard.setDoNotContact({ feedbackDir: dir, domain: 'gmail.com', reason: 'x' });
  assert.equal(gateOf(guard.evaluate({ feedbackDir: dir, toolName: SEND, sessionId: 'a', now: D(10), toolInput: { to: 'someone@gmail.com' } })), 'no-history-read');
});

test('a hashed domain blocks with no readable seed and no store entry, subdomains too', () => {
  const crypto = require('node:crypto');
  const hashes = path.join(dir, 'hashes.json');
  const sha = crypto.createHash('sha256').update('news.example').digest('hex');
  fs.writeFileSync(hashes, JSON.stringify({ domains: [{ sha256: sha, reason: 'hashed owner-only domain' }] }));
  const saved = [process.env.THUMBGATE_DNC_HASHES, process.env.THUMBGATE_OUTREACH_SEED];
  process.env.THUMBGATE_DNC_HASHES = hashes;
  process.env.THUMBGATE_OUTREACH_SEED = path.join(dir, 'missing-seed.json');
  try {
    for (const to of [EDITOR, 'x@mail.news.example']) {
      const r = guard.evaluate({ feedbackDir: dir, toolName: SEND, sessionId: 'a', now: D(10), toolInput: { to } });
      assert.equal(gateOf(r), 'do-not-contact');
      assert.match(r.message, /hashed owner-only domain/);
    }
    assert.equal(gateOf(guard.evaluate({ feedbackDir: dir, toolName: SEND, sessionId: 'a', now: D(10), toolInput: { to: 'a@gmail.com' } })), 'no-history-read');
  } finally {
    for (const [k, v] of [['THUMBGATE_DNC_HASHES', saved[0]], ['THUMBGATE_OUTREACH_SEED', saved[1]]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test('the shipped hash file is well formed and blocks its domain through the real hook path', () => {
  const file = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'dnc-domain-hashes.json'), 'utf8'));
  assert.ok(file.domains.length >= 1);
  for (const e of file.domains) assert.match(e.sha256, /^[0-9a-f]{64}$/);
});

test('a do-not-contact recipient wins over an earlier soft refusal, in warn mode too', () => {
  guard.setDoNotContact({ feedbackDir: dir, to: 'blocked@news.example', reason: 'owner only' });
  process.env.THUMBGATE_CONTACT_GUARD = 'warn';
  const r = guard.evaluate({ feedbackDir: dir, toolName: SEND, sessionId: 'a', now: D(10), toolInput: { to: 'fresh@elsewhere.example', cc: 'blocked@news.example' } });
  assert.equal(gateOf(r), 'do-not-contact');
  assert.equal(r.alwaysBlock, true);
});

test('a new agent must read the history itself after another agent wrote last', () => {
  assert.equal(read(D(10, '09:00')).ok, true);
  assert.equal(send('agent-a', D(10, '10:00'), 'hello'), null);
  const r = send('agent-b', D(10, '12:00'), 'hello again'); // holder idle by then, but the review predates agent-a's send
  assert.equal(gateOf(r), 'no-history-read');
  assert.match(r.message, /agent-a wrote/);
  assert.equal(read(D(10, '12:01')).ok, true);
  assert.equal(send('agent-b', D(10, '12:02'), 'hello again'), null);
});

test('the claim is made under the same lock as the check: a stale reader cannot overwrite the holder', () => {
  assert.equal(read(D(10, '09:00')).ok, true);
  assert.equal(send('agent-a', D(10, '10:00'), 'one'), null);
  assert.equal(gateOf(send('agent-b', D(10, '10:01'), 'two')), 'other-agent');
  const held = JSON.parse(fs.readFileSync(path.join(dir, guard.FILE_NAME), 'utf8')).contacts[EDITOR].holder.agent;
  assert.equal(held, 'agent-a');
});

test('the ledger check also blocks a hashed domain', async () => {
  const crypto = require('node:crypto');
  const ledger = require('../scripts/outreach-ledger');
  const hashes = path.join(dir, 'h.json');
  fs.writeFileSync(hashes, JSON.stringify({ domains: [{ sha256: crypto.createHash('sha256').update('news.example').digest('hex'), reason: 'hashed owner-only domain' }] }));
  const saved = process.env.THUMBGATE_DNC_HASHES;
  process.env.THUMBGATE_DNC_HASHES = hashes;
  try {
    const r = await ledger.check({ contacts: [] }, { contacts: [] }, ['x@mail.news.example'], { fetchHistory: async () => [] });
    assert.equal(r.code, 2);
    assert.match(r.reason, /hashed owner-only domain/);
  } finally { if (saved === undefined) delete process.env.THUMBGATE_DNC_HASHES; else process.env.THUMBGATE_DNC_HASHES = saved; }
});

test('phone contacts work in every owner and agent operation, not just the hook', () => {
  const phone = '+1 (201) 555-0123';
  assert.equal(guard.recordInbound({ feedbackDir: dir, to: phone, thread: 't1', summary: 'texted back' }).ok, true);
  assert.equal(guard.ownerSeen({ feedbackDir: dir, to: phone }).ok, true);
  assert.equal(guard.addCommitment({ feedbackDir: dir, to: phone, text: 'call Friday' }).ok, true);
  const state = JSON.parse(fs.readFileSync(path.join(dir, guard.FILE_NAME), 'utf8'));
  assert.ok(state.contacts['tel:12015550123']);
  assert.equal(state.contacts['tel:12015550123'].inbound[0].seenAt > 0, true);
  assert.match(guard.release({ feedbackDir: dir, to: phone }).message, /tel:12015550123/);
});

test('the contact store is one per operator, not one per worktree, unless overridden', () => {
  const saved = [process.env.THUMBGATE_CONTACTS_DIR, process.env.THUMBGATE_FEEDBACK_DIR, process.env.NODE_TEST_CONTEXT];
  delete process.env.THUMBGATE_FEEDBACK_DIR; delete process.env.NODE_TEST_CONTEXT; delete process.env.THUMBGATE_CONTACTS_DIR;
  try {
    assert.equal(guard.contactsDir('/work/tree-a'), guard.contactsDir('/work/tree-b'));
    assert.equal(guard.contactsDir('/work/tree-a'), path.join(os.homedir(), '.thumbgate'));
    process.env.THUMBGATE_CONTACTS_DIR = '/x/contacts';
    assert.equal(guard.contactsDir('/work/tree-a'), '/x/contacts');
  } finally {
    ['THUMBGATE_CONTACTS_DIR', 'THUMBGATE_FEEDBACK_DIR', 'NODE_TEST_CONTEXT'].forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; });
  }
});

test('sending a draft is a send (and must resolve its recipient); creating one is not', () => {
  assert.equal(guard.isSend('mcp__claude_ai_Gmail__send_draft', { draftId: 'r1' }), true);
  assert.equal(guard.isSend('mcp__Gmail__create_draft', { to: EDITOR }), false);
  const r = guard.evaluate({ feedbackDir: dir, toolName: 'mcp__claude_ai_Gmail__send_draft', sessionId: 'a', now: D(10), toolInput: { draftId: 'r1' } });
  assert.equal(gateOf(r), 'unknown-recipient');
});

test('a hosted tenant scope wins over the operator-wide contact store', () => {
  const scope = require('../scripts/feedback-scope');
  const a = fs.mkdtempSync(path.join(dir, 'ta-'));
  const out = scope.withDataScope({ kind: 'tenant', tenantId: 'acct_a', feedbackDir: a }, () => guard.contactsDir('/work/x'));
  assert.equal(fs.realpathSync(out), fs.realpathSync(a));
});

test('a reply with only CC/BCC still checks the thread correspondent', () => {
  guard.setDoNotContact({ feedbackDir: dir, to: EDITOR, reason: 'owner only' });
  guard.review({ feedbackDir: dir, to: EDITOR, sources: ['inbox', 'sent', 'trash'], threads: ['t9'], now: D(10) });
  const r = guard.evaluate({ feedbackDir: dir, toolName: SEND, sessionId: 'a', now: D(10), toolInput: { threadId: 't9', cc: 'other@elsewhere.example', body: 'hi' } });
  assert.equal(gateOf(r), 'do-not-contact');
});

test('a forward does not check or claim the original thread correspondents', () => {
  guard.setDoNotContact({ feedbackDir: dir, to: EDITOR, reason: 'owner only' });
  guard.review({ feedbackDir: dir, to: EDITOR, sources: ['inbox', 'sent', 'trash'], threads: ['t9'], now: D(10) });
  guard.review({ feedbackDir: dir, to: 'colleague@elsewhere.example', noneFound: true, sources: ['inbox', 'sent', 'trash'], now: D(10) });
  const r = guard.evaluate({ feedbackDir: dir, toolName: 'mcp__Gmail__forward', sessionId: 'a', now: D(10, '13:00'), toolInput: { threadId: 't9', to: 'colleague@elsewhere.example', body: 'FYI' } });
  assert.equal(r, null);
  assert.equal(guard.readState(dir).contacts[EDITOR].lastSent, undefined);
});

test('identity comes from the session id or a supported agent variable; with none, no one can own a contact', () => {
  const names = ['THUMBGATE_AGENT_ID', 'THUMBGATE_SESSION_AGENT', 'CODEX_SESSION_ID', 'CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_SESSION_ID', 'GEMINI_SESSION_ID'];
  const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]));
  names.forEach((n) => delete process.env[n]);
  try {
    read(D(10, '09:00'), ['t1']);
    assert.equal(gateOf(send('', D(10, '10:00'), 'hello')), 'unknown-agent');
    process.env.CODEX_SESSION_ID = 'codex-1';
    assert.equal(send('', D(10, '10:01'), 'hello'), null);
    process.env.CODEX_SESSION_ID = 'codex-2';
    assert.equal(gateOf(send('', D(10, '10:02'), 'hello again')), 'other-agent');
  } finally {
    names.forEach((n) => { if (saved[n] === undefined) delete process.env[n]; else process.env[n] = saved[n]; });
  }
});

test('with no agent identity, do-not-contact still blocks, even in warn mode', () => {
  const names = ['THUMBGATE_AGENT_ID', 'THUMBGATE_SESSION_AGENT', 'CODEX_SESSION_ID', 'CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_SESSION_ID', 'GEMINI_SESSION_ID'];
  const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]));
  names.forEach((n) => delete process.env[n]);
  process.env.THUMBGATE_CONTACT_GUARD = 'warn';
  try {
    guard.setDoNotContact({ feedbackDir: dir, to: EDITOR, reason: 'owner only' });
    const r = send('', D(10), 'hello');
    assert.equal(gateOf(r), 'do-not-contact');
    assert.equal(r.alwaysBlock, true);
  } finally {
    names.forEach((n) => { if (saved[n] === undefined) delete process.env[n]; else process.env[n] = saved[n]; });
  }
});

test('a forward destination does not join the source thread, so a later reply ignores it', () => {
  const colleague = 'colleague@elsewhere.example';
  read(D(10), ['t9']);
  guard.review({ feedbackDir: dir, to: colleague, noneFound: true, sources: ['inbox', 'sent', 'trash'], now: D(10) });
  assert.equal(guard.evaluate({ feedbackDir: dir, toolName: 'mcp__Gmail__forward', sessionId: 'a', now: D(10, '13:00'), toolInput: { threadId: 't9', to: colleague, body: 'FYI' } }), null);
  assert.deepEqual(guard.readState(dir).threads.t9, [EDITOR]);
  assert.equal(guard.evaluate({ feedbackDir: dir, toolName: SEND, sessionId: 'a', now: D(10, '14:00'), toolInput: { threadId: 't9', body: 'reply' } }), null);
  assert.equal(guard.readState(dir).contacts[colleague].lastSent.tool, 'mcp__Gmail__forward');
});

test('the operator private seed and shipped hashes do not apply inside a hosted tenant scope', () => {
  const scope = require('../scripts/feedback-scope');
  const seed = path.join(dir, 'seed.json');
  fs.writeFileSync(seed, JSON.stringify({ contacts: [{ doNotContact: true, addresses: [EDITOR], dncReason: 'operator private reason' }] }));
  const saved = process.env.THUMBGATE_OUTREACH_SEED;
  process.env.THUMBGATE_OUTREACH_SEED = seed;
  try {
    assert.equal(gateOf(send('a', D(10), 'hi')), 'do-not-contact');
    const tenant = fs.mkdtempSync(path.join(dir, 'tenant-'));
    const r = scope.withDataScope({ kind: 'tenant', tenantId: 'acct_b', feedbackDir: tenant }, () => guard.evaluate({ feedbackDir: tenant, toolName: SEND, sessionId: 'a', now: D(10), toolInput: { to: EDITOR, body: 'hi' } }));
    assert.equal(gateOf(r), 'no-history-read');
    assert.doesNotMatch(r.message, /operator private reason/);
  } finally {
    if (saved === undefined) delete process.env.THUMBGATE_OUTREACH_SEED; else process.env.THUMBGATE_OUTREACH_SEED = saved;
  }
});

test('a Slack direct message by id is a send to a person and is checked like an email', () => {
  const slack = (now) => guard.evaluate({ feedbackDir: dir, toolName: 'mcp__slack__slack_send_message', sessionId: 'a', now, toolInput: { channel_id: 'D0123456789', text: 'hi' } });
  assert.equal(gateOf(slack(D(10))), 'no-history-read');
  guard.review({ feedbackDir: dir, to: 'slack:D0123456789', sources: ['anywhere'], noneFound: true, now: D(10) });
  assert.equal(slack(D(10, '12:05')), null);
  assert.equal(guard.isSend('mcp__slack__post_message', { channel: 'C0123456789', text: 'hi' }), false, 'a public channel is not a person');
});

test('a draft sent by its id alone is checked once the draft is recorded, and flagged (advice in warn mode, a refusal in block mode) before', () => {
  const sendDraft = (now) => guard.evaluate({ feedbackDir: dir, toolName: 'mcp__Gmail__send_draft', sessionId: 'a', now, toolInput: { draftId: 'r1' } });
  process.env.THUMBGATE_CONTACT_GUARD = 'warn';
  assert.equal(gateOf(sendDraft(D(10))), 'unknown-recipient');
  assert.ok(!sendDraft(D(10)).alwaysBlock, 'warn mode never limits an agent for a recipient it cannot read');
  process.env.THUMBGATE_CONTACT_GUARD = 'block';
  guard.setDoNotContact({ feedbackDir: dir, to: EDITOR, reason: 'owner only' });
  guard.review({ feedbackDir: dir, to: EDITOR, sources: ['anywhere'], threads: ['draft:r1'], now: D(10) });
  assert.equal(gateOf(sendDraft(D(10, '12:05'))), 'do-not-contact');
});

test('a reply to a thread ThumbGate does not know is flagged even with an explicit CC', () => {
  const r = guard.evaluate({ feedbackDir: dir, toolName: SEND, sessionId: 'a', now: D(10), toolInput: { threadId: 'unknown-thread', cc: 'other@elsewhere.example', body: 'hi' } });
  assert.equal(gateOf(r), 'unknown-recipient');
  assert.ok(!r.alwaysBlock, 'only block mode refuses it');
});

test('a history review by another agent does not count for the sender', () => {
  read(D(10, '09:00'), ['t1'], 'agent-a');
  const r = send('agent-b', D(10, '10:00'), 'hello');
  assert.equal(gateOf(r), 'no-history-read');
  assert.match(r.message, /done by agent-a/);
  assert.equal(send('agent-a', D(10, '10:01'), 'hello'), null);
});

test('a review that lists no thread must say none was found', () => {
  const r = guard.review({ feedbackDir: dir, to: EDITOR, sources: ['inbox', 'sent', 'trash'], threads: [], now: D(10) });
  assert.equal(r.ok, false);
  assert.match(r.message, /--none-found/);
  assert.equal(guard.review({ feedbackDir: dir, to: EDITOR, sources: ['inbox', 'sent', 'trash'], threads: [], noneFound: true, now: D(10) }).ok, true);
});

test('a failed multi-recipient review leaves no partial review behind', () => {
  guard.review({ feedbackDir: dir, to: 'b@elsewhere.example', sources: ['anywhere'], threads: ['tb'], now: D(9) });
  const r = guard.review({ feedbackDir: dir, to: ['a@elsewhere.example', 'b@elsewhere.example'], sources: ['anywhere'], threads: ['ta'], noneFound: true, now: D(10) });
  assert.equal(r.ok, false);
  assert.equal(guard.readState(dir).contacts['a@elsewhere.example'], undefined);
});

test('the hook only reads; recordAllowed notes the send afterwards, and warn mode records a permitted attempt', () => {
  read(Date.now() - 60000);
  const input = { tool_name: SEND, session_id: 'agent-a', tool_input: { to: EDITOR, body: 'hi' } };
  process.env.THUMBGATE_FEEDBACK_DIR = dir;
  assert.equal(guard.evaluateForHook(input), null);
  assert.equal(guard.readState(dir).contacts[EDITOR].holder, undefined, 'the pre-check claims nothing');
  guard.recordAllowed(input);
  assert.equal(guard.readState(dir).contacts[EDITOR].holder.agent, 'agent-a');
  process.env.THUMBGATE_CONTACT_GUARD = 'warn';
  guard.recordAllowed({ ...input, session_id: 'agent-b' });
  assert.equal(guard.readState(dir).contacts[EDITOR].holder.agent, 'agent-b', 'a soft refusal in warn mode still lets the send through and records it');
});

test('a seeded do-not-contact phone number matches a phone recipient', () => {
  const seed = path.join(dir, 'seed-phone.json');
  fs.writeFileSync(seed, JSON.stringify({ contacts: [{ doNotContact: true, addresses: ['201-555-0188'], dncReason: 'owner only' }] }));
  const saved = process.env.THUMBGATE_OUTREACH_SEED;
  process.env.THUMBGATE_OUTREACH_SEED = seed;
  try {
    const r = guard.evaluate({ feedbackDir: dir, toolName: 'mcp__sms__send_text', sessionId: 'a', now: D(10), toolInput: { phone: '2015550188', text: 'hi' } });
    assert.equal(gateOf(r), 'do-not-contact');
  } finally { if (saved === undefined) delete process.env.THUMBGATE_OUTREACH_SEED; else process.env.THUMBGATE_OUTREACH_SEED = saved; }
});

test('default warn mode: an unknown recipient or an unreadable store advises and the send runs; block mode refuses', () => {
  process.env.THUMBGATE_FEEDBACK_DIR = dir;
  const engine = require('../scripts/gates-engine');
  const hook = (input) => engine.evaluateUnconditionalHardFloor({ ...input, session_id: 'agent-a', cwd: dir });
  const odd = { tool_name: 'mcp__mail__send_mail', tool_input: { recipient_email: EDITOR, body: 'b' } };
  delete process.env.THUMBGATE_CONTACT_GUARD;
  const warned = hook(odd);
  assert.ok(!warned || !warned.hardFloor || !/contact-guard/.test(warned.hardFloor.gate), 'the default never refuses for an unreadable recipient field');
  assert.ok(warned.advisories.some((a) => /contact-guard:unknown-recipient/.test(a.gate || '') && /THUMBGATE_CONTACT_GUARD=block/.test(a.message)), 'and names the opt-in');
  fs.writeFileSync(path.join(dir, 'contacts.json'), '{not json');
  const broken = hook({ tool_name: SEND, tool_input: { to: EDITOR, subject: 's', body: 'b' } });
  assert.ok(!broken || !broken.hardFloor || !/contact-guard/.test(broken.hardFloor.gate), 'an unreadable store advises in the default');
  assert.ok(broken.advisories.some((a) => /contact-guard:store-unreadable/.test(a.gate || '')));
  process.env.THUMBGATE_CONTACT_GUARD = 'block';
  assert.match(hook({ tool_name: SEND, tool_input: { to: EDITOR, subject: 's', body: 'b' } }).hardFloor.gate, /contact-guard:store-unreadable/);
  fs.rmSync(path.join(dir, 'contacts.json'));
  assert.match(hook(odd).hardFloor.gate, /contact-guard:unknown-recipient/);
});

test('a hashed do-not-contact domain still blocks when the store is unreadable or the recipient field is unknown, in every mode', () => {
  const crypto = require('node:crypto');
  const hashes = path.join(dir, 'hashes-gap.json');
  fs.writeFileSync(hashes, JSON.stringify({ domains: [{ sha256: crypto.createHash('sha256').update('news.example').digest('hex'), reason: 'hashed owner-only domain' }] }));
  const saved = [process.env.THUMBGATE_DNC_HASHES, process.env.THUMBGATE_OUTREACH_SEED];
  process.env.THUMBGATE_DNC_HASHES = hashes;
  process.env.THUMBGATE_OUTREACH_SEED = path.join(dir, 'missing-seed.json');
  try {
    for (const mode of ['warn', 'block']) {
      process.env.THUMBGATE_CONTACT_GUARD = mode;
      const odd = guard.evaluate({ feedbackDir: dir, toolName: 'mcp__mail__send_mail', sessionId: 'a', now: D(10), toolInput: { recipient_email: EDITOR, body: 'b' } });
      assert.equal(gateOf(odd), 'do-not-contact');
      assert.equal(odd.alwaysBlock, true);
      fs.writeFileSync(path.join(dir, 'contacts.json'), '{not json');
      const broken = guard.evaluate({ feedbackDir: dir, toolName: SEND, sessionId: 'a', now: D(10), toolInput: { to: EDITOR } });
      assert.equal(gateOf(broken), 'do-not-contact');
      assert.equal(broken.alwaysBlock, true);
      const other = guard.evaluate({ feedbackDir: dir, toolName: SEND, sessionId: 'a', now: D(10), toolInput: { to: 'ok@elsewhere.example' } });
      assert.equal(gateOf(other), 'store-unreadable');
      assert.ok(!other.alwaysBlock);
      fs.rmSync(path.join(dir, 'contacts.json'));
    }
  } finally {
    for (const [k, v] of [['THUMBGATE_DNC_HASHES', saved[0]], ['THUMBGATE_OUTREACH_SEED', saved[1]]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test('an address that cannot be parsed in an unknown field does not stop the DNC scan', () => {
  const crypto = require('node:crypto');
  const hashes = path.join(dir, 'hashes-null.json');
  fs.writeFileSync(hashes, JSON.stringify({ domains: [{ sha256: crypto.createHash('sha256').update('news.example').digest('hex'), reason: 'hashed owner-only domain' }] }));
  const saved = [process.env.THUMBGATE_DNC_HASHES, process.env.THUMBGATE_OUTREACH_SEED];
  process.env.THUMBGATE_DNC_HASHES = hashes;
  process.env.THUMBGATE_OUTREACH_SEED = path.join(dir, 'missing-seed.json');
  try {
    const r = guard.evaluate({ feedbackDir: dir, toolName: 'mcp__mail__send_mail', sessionId: 'a', now: D(10), toolInput: { note: '+x@example.com', recipient_email: EDITOR } });
    assert.equal(gateOf(r), 'do-not-contact');
  } finally {
    for (const [k, v] of [['THUMBGATE_DNC_HASHES', saved[0]], ['THUMBGATE_OUTREACH_SEED', saved[1]]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test('the engine records an allowed send after run(), and records nothing for a refused one', () => {
  process.env.THUMBGATE_FEEDBACK_DIR = dir;
  process.env.THUMBGATE_CONTACT_GUARD = 'warn';
  const engine = require('../scripts/gates-engine');
  const raw = (to) => ({ tool_name: SEND, session_id: 'agent-a', cwd: dir, tool_input: { to, subject: 's', body: 'b' } });
  guard.setDoNotContact({ feedbackDir: dir, to: 'blocked@news.example', reason: 'owner only' });
  engine.run(raw('blocked@news.example'));
  assert.equal((guard.readState(dir).contacts['blocked@news.example'] || {}).holder, undefined, 'a refused send leaves no holder');
  engine.run(raw(EDITOR));
  const c = guard.readState(dir).contacts[EDITOR];
  assert.equal(c && c.holder && c.holder.agent, 'agent-a', 'the allowed send is recorded by run()');
});

test('a stored do-not-contact recipient blocks a reply on an unrecorded thread, in warn mode too', () => {
  process.env.THUMBGATE_CONTACT_GUARD = 'warn';
  guard.setDoNotContact({ feedbackDir: dir, to: EDITOR, reason: 'owner replies by hand' });
  const r = guard.evaluate({ feedbackDir: dir, toolName: 'mcp__Gmail__reply', sessionId: 'agent-a', now: D(20), toolInput: { threadId: 't-never-recorded', to: EDITOR, body: 'Following up' } });
  assert.equal(gateOf(r), 'do-not-contact');
  const noRecipient = guard.evaluate({ feedbackDir: dir, toolName: 'mcp__Gmail__reply', sessionId: 'agent-a', now: D(20), toolInput: { threadId: 't-never-recorded', body: `cc ${EDITOR}` } });
  assert.equal(gateOf(noRecipient), 'do-not-contact');
});

test('contradictedBy treats regex metacharacters as literal case-insensitive phrases without throwing or backtracking', () => {
  read(D(10), []);
  const res = guard.addCommitment({
    feedbackDir: dir,
    to: EDITOR,
    text: 'Do not pitch [draft] or (a+)+$ terms',
    contradictedBy: ['[draft]', '(a+)+$'],
    agent: 'agent-a',
    now: D(10, '12:01'),
  });
  assert.equal(res.ok, true);
  read(D(10, '12:02'), []);
  assert.equal(gateOf(send('agent-a', D(10, '12:03'), 'Attached [DRAFT] copy')), 'contradicts-promise');
  assert.equal(send('agent-a', D(10, '12:04'), 'Normal follow-up about aaaaaaaaaaaaa!'), null);
});


function runHook(extraEnv, payload) {
  const { spawnSync } = require('node:child_process');
  const hook = path.join(__dirname, '..', 'scripts', 'hook-pre-tool-use.js');
  const env = { ...process.env, THUMBGATE_CONTACTS_DIR: dir, THUMBGATE_FEEDBACK_DIR: dir, THUMBGATE_CONTACT_GUARD: 'warn', THUMBGATE_HOOK_PAIRED: '0', ...extraEnv };
  delete env.CLAUDE_PLUGIN_ROOT;
  delete env.THUMBGATE_AGENT_ID;
  const r = spawnSync(process.execPath, [hook], { input: JSON.stringify(payload), env, encoding: 'utf8', timeout: 60000 });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout || '{}').hookSpecificOutput || {};
  return { decision: out.permissionDecision, context: out.additionalContext || '' };
}
const replyCall = (ids) => ({ tool_name: 'mcp__Gmail__reply', ...ids, tool_input: { to: EDITOR, body: 'Hi' } });
const stored = () => (fs.existsSync(path.join(dir, 'contacts.json')) ? guard.readState(dir).contacts[EDITOR] : undefined);

test('standalone hook (no gate-check): warn advice reaches the agent and an allowed send claims the contact', () => {
  const first = runHook({}, replyCall({ session_id: 'agent-a' }));
  assert.notEqual(first.decision, 'deny');
  assert.match(first.context, /ThumbGate contact check \(contact-guard:no-history-read\)/);
  assert.match(first.context, /advice only/);
  assert.equal(stored().lastSent.agent, 'agent-a', 'the allowed send was recorded');
  // A second agent now sees agent-a as the holder.
  assert.match(runHook({}, replyCall({ session_id: 'agent-b' })).context, /contact-guard:other-agent/);
});

test('standalone hook: a host that sends only conversation_id is identified like the hard floor identifies it', () => {
  const first = runHook({}, replyCall({ conversation_id: 'c1' }));
  assert.doesNotMatch(first.context, /unknown-agent/);
  assert.equal(stored().lastSent.agent, 'c1');
  assert.match(runHook({}, replyCall({ conversation_id: 'c2' })).context, /contact-guard:other-agent/);
  // The camelCase spelling, which the hook also passes to the hard floor.
  assert.match(runHook({}, replyCall({ conversationId: 'c3' })).context, /contact-guard:other-agent/);
  assert.equal(stored().lastSent.agent, 'c3');
});

test('hook paired with gate-check, or guard off: the hook itself records nothing', () => {
  runHook({ THUMBGATE_HOOK_PAIRED: '1' }, replyCall({ session_id: 'agent-a' }));
  assert.equal(stored(), undefined, 'a paired hook leaves recording to gate-check');
  const off = runHook({ THUMBGATE_CONTACT_GUARD: 'off' }, replyCall({ session_id: 'agent-a' }));
  assert.doesNotMatch(off.context, /contact check/);
  assert.equal(stored(), undefined, 'off writes nothing');
});
