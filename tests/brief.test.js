'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brief = require('../scripts/brief');

const FAKE_KEY = ['sk', 'live', 'abcdefghijklmnop1234'].join('_');

function repo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'brief-'));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'auth.js'), 'const tenant = session.tenantId;\n');
  return root;
}

test('a pin with a check is ok while the code matches and drifted when it stops matching', () => {
  const root = repo();
  const pin = brief.addPin(root, 'Tenant id comes from the session', { mustMatch: 'src/auth.js:session\\.tenantId' });
  assert.equal(brief.verifyAll(root)[0].status, 'ok');
  fs.writeFileSync(path.join(root, 'src', 'auth.js'), 'const tenant = req.body.tenantId;\n');
  const [after] = brief.verifyAll(root);
  assert.equal(after.id, pin.id);
  assert.equal(after.status, 'drifted');
  assert.match(after.problems[0], /no longer matches/);
});

test('a must-not-match pin drifts when the forbidden text appears; a pin with no check is unchecked', () => {
  const root = repo();
  brief.addPin(root, 'Never read the tenant from the request body', { mustNotMatch: 'src/auth.js:req\\.body' });
  brief.addPin(root, 'Prefer small PRs');
  assert.deepEqual(brief.verifyAll(root).map((p) => p.status).sort(), ['ok', 'unchecked']);
  fs.writeFileSync(path.join(root, 'src', 'auth.js'), 'x = req.body.tenantId');
  assert.ok(brief.verifyAll(root).some((p) => p.status === 'drifted'));
});

test('a missing file is drift, and a check file outside the repository is refused', () => {
  const root = repo();
  brief.addPin(root, 'Keep the auth module', { mustMatch: 'src/auth.js:tenant' });
  fs.rmSync(path.join(root, 'src', 'auth.js'));
  assert.match(brief.verifyAll(root)[0].problems[0], /file not found/);
  assert.throws(() => brief.parseCheckSpec('../secrets.txt:.', root), /inside this repository/);
  assert.throws(() => brief.parseCheckSpec('/etc/passwd:.', root), /inside this repository/);
  assert.throws(() => brief.parseCheckSpec('src/auth.js:(', root));
  assert.throws(() => brief.parseCheckSpec('nocolon', root), /<file>:<regex>/);
});

test('pinning the same rule twice keeps one pin, and unpin removes it', () => {
  const root = repo();
  const a = brief.addPin(root, 'Same rule');
  const b = brief.addPin(root, 'Same rule');
  assert.equal(a.id, b.id);
  assert.equal(brief.readPins(root).length, 1);
  assert.equal(brief.removePin(root, a.id), true);
  assert.equal(brief.removePin(root, a.id), false);
});

test('the packet shows drift loudly and redacts secrets in pins and lessons', () => {
  const root = repo();
  brief.addPin(root, `Use key ${FAKE_KEY} only in CI`, { mustMatch: 'src/auth.js:nothing-like-this' });
  const packet = brief.buildBrief({ root, task: '' });
  const text = brief.formatBrief(packet);
  assert.equal(packet.drifted, 1);
  assert.match(text, /DRIFTED/);
  assert.ok(!text.includes(FAKE_KEY));
});

test('a malformed pins file fails verify and is never overwritten by pin; a missing file is just empty', () => {
  const root = repo();
  assert.deepEqual(brief.readPins(root), []);
  fs.mkdirSync(path.join(root, '.thumbgate'));
  fs.writeFileSync(brief.pinsPath(root), '{ not json');
  assert.equal(brief.run(['verify'], { root }).code, 1);
  assert.equal(brief.run(['pin', 'New rule'], { root }).code, 1);
  assert.equal(fs.readFileSync(brief.pinsPath(root), 'utf8'), '{ not json');
});

test('run from a subdirectory finds the repository root and its one pin store', () => {
  const root = repo();
  fs.mkdirSync(path.join(root, '.git'));
  const sub = path.join(root, 'src');
  assert.equal(brief.run(['pin', 'Tenant from session', '--must-match', 'src/auth.js:session'], { root: sub }).code, 0);
  assert.equal(fs.existsSync(path.join(sub, '.thumbgate')), false);
  assert.equal(brief.readPins(root).length, 1);
  assert.equal(brief.run(['verify'], { root: sub }).code, 0);
});

test('lessons from another project are not shown in the brief', () => {
  const root = repo();
  const feedbackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brief-fb-'));
  const row = (id, title, metadata) => JSON.stringify({ id, title, content: `${title} when deploying the release`, signal: 'negative', tags: ['negative'], metadata, timestamp: new Date().toISOString() });
  fs.writeFileSync(path.join(feedbackDir, 'memory-log.jsonl'), [
    row('m1', 'Never skip the deploy check', { project: 'some-other-project' }),
    row('m2', 'Never skip the deploy smoke test', { scope: 'global' }),
  ].join('\n') + '\n');
  const lessons = brief.findLessons('deploy the release', { feedbackDir, root, limit: 5 });
  const titles = lessons.map((l) => l.title).join('|');
  assert.ok(!titles.includes('deploy check'), titles);
  assert.ok(titles.includes('smoke test'), titles);
});

test('the command line: pin, pins, verify exits 1 on drift, brief prints a packet', () => {
  const root = repo();
  const feedbackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brief-fb-'));
  const run = (argv) => brief.run(argv, { root, feedbackDir });
  assert.equal(run(['pin', 'Tenant from session', '--must-match', 'src/auth.js:session']).code, 0);
  assert.equal(run(['verify']).code, 0);
  fs.writeFileSync(path.join(root, 'src', 'auth.js'), 'nothing');
  const verify = run(['verify']);
  assert.equal(verify.code, 1);
  assert.match(verify.out, /drifted/);
  const packet = run(['add a login endpoint']);
  assert.equal(packet.code, 0);
  assert.match(packet.out, /# ThumbGate brief/);
  assert.match(packet.out, /Task: add a login endpoint/);
  assert.equal(run(['pin']).code, 1);
  assert.equal(run(['unpin', 'pin_nope']).code, 1);
});
