'use strict';

// Hermetic tests for the push half of scripts/hosted-feedback-sync.js: device link, sanitizing, ingest, backfill.
// No network (fetchImpl is injected); every write goes to a temp directory.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const sync = require('../scripts/hosted-feedback-sync');

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

function writeJsonl(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
}

function readJsonl(dir, name) {
  const file = path.join(dir, name);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

function localRows(root) {
  writeJsonl(path.join(root, 'feedback-log.jsonl'), [
    {
      id: 'fb_1', signal: 'negative', timestamp: '2026-12-01T10:00:00.000Z', context: 'Agent force-pushed main',
      whatToChange: 'never force push', conversationWindow: [{ role: 'user', content: 'PRIVATE CHAT' }],
      lastAction: { tool: 'Bash', command: 'rm -rf build' }, reviewOrigin: 'human', tags: ['git'],
    },
    { id: 'fb_2', signal: 'positive', timestamp: '2026-12-02T10:00:00.000Z', context: 'Good verification', reviewOrigin: 'automated' },
    { id: 'fb_bad', signal: 'meh', timestamp: '2026-12-02T10:00:00.000Z' },
  ]);
  writeJsonl(path.join(root, 'memory-log.jsonl'), [
    { id: 'mem_1', title: 'Never force push', content: 'Always use a PR', timestamp: '2026-12-01T10:00:01.000Z', category: 'error' },
    { id: 'mem_pruned', title: 'old', timestamp: '2026-12-01T10:00:01.000Z', pruned: true },
  ]);
  // The nested store that a hook run from the home folder writes to.
  writeJsonl(path.join(root, '.thumbgate', 'audit-trail.jsonl'), [
    { id: 'audit_1', timestamp: '2026-12-07T09:00:00.000Z', toolName: 'Bash', toolInput: { command: 'rm -rf /' }, decision: 'deny', gateId: 'rm-rf', message: 'blocked' },
    { id: 'audit_2', timestamp: '2026-12-07T09:01:00.000Z', toolName: 'Bash', decision: 'warn', gateId: 'token-shunt' },
    { id: 'audit_3', timestamp: '2026-12-07T09:02:00.000Z', toolName: 'Read', decision: 'allow' },
  ]);
}

test('sanitizeSyncRow keeps only safe fields', () => {
  const row = sync.sanitizeSyncRow('feedback', {
    id: 'fb_1', signal: 'negative', timestamp: '2026-12-01T10:00:00.000Z', context: 'x'.repeat(900),
    conversationWindow: [{ content: 'chat' }], lastAction: { tool: 'Bash', command: 'private command' }, toolInput: { a: 1 },
  });
  assert.equal(row.signal, 'negative');
  assert.equal(row.tool, 'Bash');
  assert.ok(row.context.length <= 500);
  assert.ok(row.tags.includes('local-origin'));
  assert.equal(row.conversationWindow, undefined);
  assert.equal(row.lastAction, undefined);
  assert.equal(sync.sanitizeSyncRow('feedback', { id: 'a', signal: 'meh', timestamp: '2026-12-01T10:00:00Z' }), null);
  assert.equal(sync.sanitizeSyncRow('gate', { id: 'g', timestamp: '2026-12-01T10:00:00Z', decision: 'allow' }), null);
  const gate = sync.sanitizeSyncRow('gate', { id: 'g', timestamp: '2026-12-01T10:00:00Z', decision: 'deny', toolInput: { command: 'x' } });
  assert.equal(gate.toolInput, undefined);
  assert.equal(gate.decision, 'deny');
});

test('device link: code, approval, one-time token, unknown and expired codes', () => {
  const dir = tmp('tg-dev-');
  const created = sync.createDeviceCode(dir, { now: 1000 });
  assert.match(created.userCode, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.equal(sync.exchangeDeviceCode(dir, created.deviceCode, { now: 2000 }).status, 'pending');
  assert.equal(sync.approveDeviceCode(dir, 'NOPE-NOPE', { subjectType: 'admin' }, { now: 2000 }).ok, false);
  assert.equal(sync.approveDeviceCode(dir, created.userCode, null, { now: 2000 }).ok, false);
  assert.equal(sync.approveDeviceCode(dir, created.userCode.toLowerCase(), { subjectType: 'admin', email: 'o@example.com' }, { now: 2000 }).ok, true);
  const got = sync.exchangeDeviceCode(dir, created.deviceCode, { now: 3000 });
  assert.equal(got.status, 'approved');
  assert.match(got.token, /^tgsync_[0-9a-f]{64}$/);
  assert.equal(sync.exchangeDeviceCode(dir, created.deviceCode, { now: 3000 }).status, 'expired', 'token is handed out once');
  assert.equal(sync.resolveDeviceToken(dir, got.token).identity.subjectType, 'admin');
  assert.equal(sync.resolveDeviceToken(dir, 'tgsync_nope'), null);
  assert.equal(fs.readFileSync(path.join(dir, 'sync-devices.json'), 'utf8').includes(got.token), false, 'only a hash is stored');
  const late = sync.createDeviceCode(dir, { now: 0 });
  assert.equal(sync.exchangeDeviceCode(dir, late.deviceCode, { now: 11 * 60 * 1000 }).status, 'expired');
  assert.equal(sync.revokeDeviceToken(dir, got.token), true);
  assert.equal(sync.resolveDeviceToken(dir, got.token), null);
});

test('ingestRows dedupes by id, sanitizes again and rejects bad batches', () => {
  const dir = tmp('tg-ingest-');
  const rows = [
    { id: 'fb_1', signal: 'positive', timestamp: '2026-12-01T10:00:00.000Z', context: 'ok', toolInput: { x: 1 } },
    { id: 'bad', signal: 'x', timestamp: 'nope' },
  ];
  assert.deepEqual(sync.ingestRows(dir, 'feedback', rows), { ok: true, accepted: 1, duplicates: 0, rejected: 1 });
  assert.deepEqual(sync.ingestRows(dir, 'feedback', rows), { ok: true, accepted: 0, duplicates: 1, rejected: 1 });
  const stored = readJsonl(dir, 'feedback-log.jsonl');
  assert.equal(stored.length, 1);
  assert.equal(stored[0].syncOrigin, 'device');
  assert.equal(stored[0].toolInput, undefined);
  assert.equal(sync.ingestRows(dir, 'nope', rows).ok, false);
  assert.equal(sync.ingestRows(dir, 'feedback', new Array(501).fill(rows[0])).error, 'too_many_rows');
  assert.equal(sync.countIngested(dir).feedback, 1);
});

test('collectLocalRows reads root and nested stores; allow rows and pruned lessons stay local', () => {
  const root = tmp('tg-root-');
  localRows(root);
  assert.deepEqual(sync.collectLocalRows(root, 'feedback').map((r) => r.id), ['fb_1', 'fb_2']);
  assert.deepEqual(sync.collectLocalRows(root, 'gate').map((r) => r.id), ['audit_1', 'audit_2']);
  assert.deepEqual(sync.collectLocalRows(root, 'lesson').map((r) => r.id), ['mem_1']);
});

test('push: not linked is skipped; linked run backfills once, then only sends new rows', async () => {
  const root = tmp('tg-push-');
  localRows(root);
  assert.equal((await sync.pushLocalToHosted({ syncDir: root })).reason, 'not_linked');
  fs.writeFileSync(path.join(root, 'hosted-sync.json'), JSON.stringify({ token: 'tgsync_x', baseUrl: 'https://example.test' }));
  const server = tmp('tg-srv-');
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, auth: init.headers.Authorization });
    const res = sync.ingestRows(server, body.kind, body.rows);
    return { ok: true, status: 200, json: async () => res };
  };
  const first = await sync.pushLocalToHosted({ syncDir: root, fetchImpl });
  assert.equal(first.ok, true);
  assert.equal(first.backfill, true);
  assert.equal(first.perKind.feedback.accepted, 2);
  assert.equal(first.perKind.lesson.accepted, 1);
  assert.equal(first.perKind.gate.accepted, 2);
  assert.ok(calls.every((c) => c.auth === 'Bearer tgsync_x' && c.url === 'https://example.test/v1/sync/ingest'));
  const callCount = calls.length;
  const second = await sync.pushLocalToHosted({ syncDir: root, fetchImpl });
  assert.equal(second.backfill, false);
  assert.equal(calls.length, callCount, 'nothing new, nothing sent');
  writeJsonl(path.join(root, 'feedback-log.jsonl'), [{ id: 'fb_3', signal: 'negative', timestamp: '2026-12-08T10:00:00.000Z', context: 'new' }]);
  const third = await sync.pushLocalToHosted({ syncDir: root, fetchImpl });
  assert.equal(third.perKind.feedback.accepted, 1);
  assert.equal(readJsonl(server, 'feedback-log.jsonl').length, 3);
});

test('push stops on a rejected token; autoPushDue honors the throttle and the off switch', async () => {
  const root = tmp('tg-tok-');
  localRows(root);
  fs.writeFileSync(path.join(root, 'hosted-sync.json'), JSON.stringify({ token: 'tgsync_bad', baseUrl: 'https://example.test' }));
  const res = await sync.pushLocalToHosted({ syncDir: root, fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({}) }) });
  assert.equal(res.error, 'token_rejected');
  assert.equal(sync.autoPushDue({ syncDir: root }), false, 'just tried: throttled');
  assert.equal(sync.autoPushDue({ syncDir: root, minIntervalMs: 0 }), true);
  process.env.THUMBGATE_HOSTED_SYNC_UP = '0';
  try { assert.equal(sync.autoPushDue({ syncDir: root, minIntervalMs: 0 }), false); } finally { delete process.env.THUMBGATE_HOSTED_SYNC_UP; }
  assert.equal(sync.autoPushDue({ syncDir: tmp('tg-none-'), minIntervalMs: 0 }), false, 'unlinked never auto-pushes');
});

test('loginDevice links after approval and writes the link file owner-only', async () => {
  const root = tmp('tg-login-');
  const server = tmp('tg-lsrv-');
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body || '{}');
    const out = url.endsWith('/v1/sync/device/code')
      ? sync.createDeviceCode(server, { label: body.label })
      : sync.exchangeDeviceCode(server, body.deviceCode);
    return { ok: true, status: 200, json: async () => out };
  };
  let approved = false;
  const result = await sync.loginDevice({
    syncDir: root, baseUrl: 'https://example.test', fetchImpl, open: false, log: () => {},
    sleep: async () => {
      if (approved) return;
      const store = JSON.parse(fs.readFileSync(path.join(server, 'sync-devices.json'), 'utf8'));
      sync.approveDeviceCode(server, Object.values(store.codes)[0].userCode, { subjectType: 'admin', email: 'o@example.com' });
      approved = true;
    },
  });
  assert.equal(result.ok, true);
  assert.equal(sync.readLink({ syncDir: root }).baseUrl, 'https://example.test');
  assert.equal(fs.statSync(path.join(root, 'hosted-sync.json')).mode & 0o077, 0);
});

test('rows of an excluded project, in a shared store, are never collected', () => {
  const root = tmp('tg-excl-');
  writeJsonl(path.join(root, 'feedback-log.jsonl'), [
    { id: 'fb_ok', signal: 'negative', timestamp: '2026-12-01T10:00:00.000Z', context: 'mine', projectKey: 'local_mine' },
    { id: 'fb_work', signal: 'negative', timestamp: '2026-12-01T10:00:01.000Z', context: 'employer', projectKey: 'local_work' },
  ]);
  const registry = require('../scripts/feedback-store-registry');
  const original = registry.projectKeyFilter;
  registry.projectKeyFilter = () => (key) => key === 'local_work';
  try {
    assert.deepEqual(sync.collectLocalRows(root, 'feedback', { cwd: root }).map((r) => r.id), ['fb_ok']);
  } finally { registry.projectKeyFilter = original; }
});

test('the current project store is included, and a new link starts a fresh backfill', async () => {
  const root = tmp('tg-cur-');
  const project = tmp('tg-proj-');
  writeJsonl(path.join(project, '.thumbgate', 'feedback-log.jsonl'), [{ id: 'fb_proj', signal: 'positive', timestamp: '2026-12-02T10:00:00.000Z', context: 'in project' }]);
  assert.ok(sync.collectLocalRows(root, 'feedback', { cwd: project, includeCwd: true }).some((r) => r.id === 'fb_proj'));
  writeJsonl(path.join(root, 'feedback-log.jsonl'), [{ id: 'fb_a', signal: 'positive', timestamp: '2026-12-02T10:00:00.000Z', context: 'a' }]);
  fs.writeFileSync(path.join(root, 'hosted-sync.json'), JSON.stringify({ token: 'tgsync_one', baseUrl: 'https://one.test' }));
  const ok = async () => ({ ok: true, status: 200, json: async () => ({ accepted: 1, duplicates: 0, rejected: 0 }) });
  await sync.pushLocalToHosted({ syncDir: root, fetchImpl: ok, cwd: root, includeCwd: true });
  const server = tmp('tg-new-');
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    return { ok: true, status: 200, json: async () => (url.startsWith('https://two.test/v1/sync/ingest') ? sync.ingestRows(server, body.kind, body.rows) : {}) };
  };
  let approved = false;
  const login = await sync.loginDevice({
    syncDir: root, baseUrl: 'https://two.test', open: false, log: () => {},
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body || '{}');
      const out = url.endsWith('/v1/sync/device/code') ? sync.createDeviceCode(server) : sync.exchangeDeviceCode(server, body.deviceCode);
      return { ok: true, status: 200, json: async () => out };
    },
    sleep: async () => {
      if (approved) return;
      const store = JSON.parse(fs.readFileSync(path.join(server, 'sync-devices.json'), 'utf8'));
      sync.approveDeviceCode(server, Object.values(store.codes)[0].userCode, { subjectType: 'admin' });
      approved = true;
    },
  });
  assert.equal(login.ok, true);
  const pushed = await sync.pushLocalToHosted({ syncDir: root, fetchImpl, cwd: root, includeCwd: true });
  assert.equal(pushed.backfill, true);
  assert.equal(pushed.perKind.feedback.accepted, 1, 'the second account receives the full history');
});

test('a hook-run auto push never reads the store of the folder it starts in', () => {
  const root = tmp('tg-auto-');
  const project = tmp('tg-work-');
  writeJsonl(path.join(project, '.thumbgate', 'feedback-log.jsonl'), [{ id: 'fb_work', signal: 'negative', timestamp: '2026-12-02T10:00:00.000Z', context: 'work repo' }]);
  assert.equal(sync.collectLocalRows(root, 'feedback', { cwd: project }).some((r) => r.id === 'fb_work'), false);
  assert.equal(sync.collectLocalRows(root, 'feedback', { cwd: project, includeCwd: true }).some((r) => r.id === 'fb_work'), true);
});

test('purgeIngested removes only device-pushed rows and the id cache forgets them', () => {
  const dir = tmp('tg-purge-');
  const file = path.join(dir, 'feedback-log.jsonl');
  writeJsonl(file, [{ id: 'own_1', signal: 'positive', timestamp: '2026-12-01T10:00:00.000Z' }]);
  const row = { id: 'dev_1', signal: 'negative', timestamp: '2026-12-02T10:00:00.000Z', context: 'x' };
  assert.equal(sync.ingestRows(dir, 'feedback', [row]).accepted, 1);
  assert.deepEqual(sync.purgeIngested(dir), { feedback: 1, lesson: 0, gate: 0 });
  const left = fs.readFileSync(file, 'utf8');
  assert.match(left, /own_1/);
  assert.doesNotMatch(left, /dev_1/);
  assert.equal(sync.ingestRows(dir, 'feedback', [row]).accepted, 1);
});
