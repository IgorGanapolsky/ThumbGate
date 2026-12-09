'use strict';

// Git-based rule sharing: export, import, tamper rejection, retirement. Everything runs in temp directories.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const share = require('../scripts/rule-share');
const team = require('../scripts/team-rules');

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const gate = (over = {}) => ({ id: 'g1', pattern: 'deploy --prod', action: 'block', message: 'No production deploys from a laptop', active: true, ...over });

function machine(gates) {
  const feedbackDir = tmp('tg-share-fb-');
  fs.writeFileSync(path.join(feedbackDir, 'auto-promoted-gates.json'), JSON.stringify({ version: 1, gates, promotionLog: [] }));
  return feedbackDir;
}
const readGates = (feedbackDir) => team.loadLocalGates({ feedbackDir }).gates;

test('export needs a named sign-off', () => {
  assert.throws(() => share.exportRules({ cwd: tmp('tg-share-repo-'), feedbackDir: machine([gate()]) }), /sign off/);
});

test('round trip: one machine exports, a teammate imports and enforces the rule with its signer', () => {
  const repo = tmp('tg-share-repo-');
  const out = share.exportRules({ cwd: repo, feedbackDir: machine([gate()]), signedBy: 'Dana', why: 'Lost a branch once' });
  assert.equal(out.written.length, 1);
  const files = fs.readdirSync(path.join(repo, 'thumbgate-rules'));
  assert.equal(files.length, 1);

  const mateDir = machine([gate({ id: 'mine', pattern: 'npm publish', action: 'warn', message: 'personal' })]);
  const res = share.importRules({ cwd: repo, feedbackDir: mateDir });
  assert.deepEqual(res.rejected, []);
  assert.equal(res.added.length, 1);
  const gates = readGates(mateDir);
  const shared = gates.find((g) => g.origin === 'repo');
  assert.equal(shared.action, 'block');
  assert.match(shared.message, /signed off by Dana/);
  assert.match(shared.message, /Lost a branch once/);
  assert.ok(gates.some((g) => g.id === 'mine'), 'personal gates are left alone');

  const again = share.importRules({ cwd: repo, feedbackDir: mateDir });
  assert.deepEqual(again.unchanged, res.added);
  assert.equal(readGates(mateDir).filter((g) => g.origin === 'repo').length, 1);
});

test('a changed rule records the fingerprint it replaced; an unchanged one is not rewritten', () => {
  const repo = tmp('tg-share-repo-');
  const fb = machine([gate()]);
  share.exportRules({ cwd: repo, feedbackDir: fb, signedBy: 'Dana' });
  const second = share.exportRules({ cwd: repo, feedbackDir: fb, signedBy: 'Dana' });
  assert.equal(second.unchanged.length, 1);
  const third = share.exportRules({ cwd: repo, feedbackDir: fb, signedBy: 'Lee', why: 'New reason' });
  assert.equal(third.written.length, 1);
  const file = path.join(repo, 'thumbgate-rules', fs.readdirSync(path.join(repo, 'thumbgate-rules'))[0]);
  const body = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(body.signedOffBy, 'Lee');
  assert.ok(body.supersedes && body.supersedes !== body.fingerprint);
});

test('tampered, unsigned, secret-bearing and invalid-regex files are rejected and never enforced', () => {
  const repo = tmp('tg-share-repo-');
  share.exportRules({ cwd: repo, feedbackDir: machine([gate()]), signedBy: 'Dana' });
  const dir = path.join(repo, 'thumbgate-rules');
  const name = fs.readdirSync(dir)[0];
  const good = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
  const write = (n, body) => fs.writeFileSync(path.join(dir, n), JSON.stringify(body));
  write(name, { ...good, message: 'edited after sign-off' });
  write('unsigned.json', { ...good, id: 'unsigned', signedOffBy: '' });
  const fakeKey = ['sk', 'ant', 'api03', 'A'.repeat(48)].join('-');
  write('secret.json', { ...good, id: 'secret', message: fakeKey });
  write('badre.json', { ...good, id: 'badre', pattern: '(' });
  const mate = machine([]);
  const res = share.importRules({ cwd: repo, feedbackDir: mate });
  const errors = Object.fromEntries(res.rejected.map((r) => [r.file, r.error]));
  assert.equal(errors[name], 'fingerprint_mismatch');
  assert.equal(errors['unsigned.json'], 'no_sign_off');
  assert.ok(errors['secret.json']);
  assert.ok(errors['badre.json']);
  assert.equal(readGates(mate).length, 0);
  assert.equal(res.ok, false);
});

test('a bad edit keeps the last good gate enforced; imported gates are not re-exported', () => {
  const repo = tmp('tg-share-repo-');
  share.exportRules({ cwd: repo, feedbackDir: machine([gate()]), signedBy: 'Dana', why: 'Because' });
  const mate = machine([]);
  share.importRules({ cwd: repo, feedbackDir: mate });
  const dir = path.join(repo, 'thumbgate-rules');
  const name = fs.readdirSync(dir)[0];
  const good = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
  fs.writeFileSync(path.join(dir, name), JSON.stringify({ ...good, message: 'edited' }));
  const res = share.importRules({ cwd: repo, feedbackDir: mate });
  assert.equal(res.rejected.length, 1);
  assert.equal(res.retired.length, 0);
  assert.equal(readGates(mate).filter((g) => g.origin === 'repo').length, 1, 'last good gate stays');
  const again = share.exportRules({ cwd: tmp('tg-share-repo-'), feedbackDir: mate, signedBy: 'Lee' });
  assert.equal(again.written.length, 0, 'repo-origin gates are not exported again');
});

test('deleting the file retires the rule on the next import; check reports drift without writing', () => {
  const repo = tmp('tg-share-repo-');
  share.exportRules({ cwd: repo, feedbackDir: machine([gate()]), signedBy: 'Dana' });
  const mate = machine([]);
  assert.equal(share.importRules({ cwd: repo, feedbackDir: mate, check: true }).ok, false);
  assert.equal(readGates(mate).length, 0, 'check writes nothing');
  share.importRules({ cwd: repo, feedbackDir: mate });
  const dir = path.join(repo, 'thumbgate-rules');
  for (const n of fs.readdirSync(dir)) fs.rmSync(path.join(dir, n));
  const res = share.importRules({ cwd: repo, feedbackDir: mate });
  assert.equal(res.retired.length, 1);
  assert.equal(readGates(mate).length, 0);
});

test('CLI wrapper exits 0 on success and 1 on a bad subcommand', () => {
  const lines = [];
  const log = (l) => lines.push(l);
  assert.equal(share.shareRulesCommand(['bogus'], { cwd: tmp('tg-share-repo-'), feedbackDir: machine([]), log }), 1);
  assert.equal(share.shareRulesCommand(['export'], { cwd: tmp('tg-share-repo-'), feedbackDir: machine([gate()]), log }), 1);
  assert.equal(share.shareRulesCommand(['export', '--signed-by', 'Dana'], { cwd: tmp('tg-share-repo-'), feedbackDir: machine([gate()]), log }), 0);
});
