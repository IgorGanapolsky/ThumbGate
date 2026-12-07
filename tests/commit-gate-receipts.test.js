'use strict';
process.env.THUMBGATE_STRICT_ENFORCEMENT = '1';
process.env.THUMBGATE_RECEIPT_SIGNING_KEY = process.env.THUMBGATE_RECEIPT_SIGNING_KEY || 'test-receipt-signing-key';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const tmpFeedback = fs.mkdtempSync(path.join(os.tmpdir(), 'commit-gate-receipts-feedback-'));
process.env.THUMBGATE_FEEDBACK_DIR = tmpFeedback;

const { recordReceipt } = require('../scripts/action-receipts');
const {
  toRepoRelative,
  selectReceiptsForStagedFiles,
  buildTrailerLines,
  addTrailers,
  runPrepareCommitMsg,
} = require('../scripts/commit-gate-receipts');

const REPO = '/tmp/fake-repo-root';

test.after(() => {
  try { fs.rmSync(tmpFeedback, { recursive: true, force: true }); } catch {}
});

test('toRepoRelative accepts repo-relative and absolute paths inside the repo only', () => {
  assert.equal(toRepoRelative('src/a.js', REPO), 'src/a.js');
  assert.equal(toRepoRelative(path.join(REPO, 'src/a.js'), REPO), 'src/a.js');
  assert.equal(toRepoRelative('/elsewhere/a.js', REPO), null);
  assert.equal(toRepoRelative('../a.js', REPO), null);
  assert.equal(toRepoRelative('', REPO), null);
  assert.equal(toRepoRelative(null, REPO), null);
});

test('selectReceiptsForStagedFiles keeps receipts for staged files only, in order, without duplicates', () => {
  const receipts = [
    { actionId: 'r-1', target: 'a.js', recordedAt: '2026-12-05T10:00:00.000Z' },
    { actionId: 'r-2', target: 'unstaged.js', recordedAt: '2026-12-05T10:01:00.000Z' },
    { actionId: 'r-3', target: path.join(REPO, 'b.js'), recordedAt: '2026-12-05T10:02:00.000Z' },
    { actionId: 'r-1', target: 'a.js', recordedAt: '2026-12-05T10:03:00.000Z' },
    { actionId: '', target: 'a.js', recordedAt: '2026-12-05T10:04:00.000Z' },
  ];
  const ids = selectReceiptsForStagedFiles({ receipts, stagedFiles: ['a.js', 'b.js'], repoRoot: REPO });
  assert.deepEqual(ids, ['r-1', 'r-3']);
});

test('selectReceiptsForStagedFiles skips receipts recorded before the last commit', () => {
  const receipts = [
    { actionId: 'old', target: 'a.js', recordedAt: '2026-12-05T09:00:00.000Z' },
    { actionId: 'new', target: 'a.js', recordedAt: '2026-12-05T11:00:00.000Z' },
    { actionId: 'bad-date', target: 'a.js', recordedAt: 'not-a-date' },
  ];
  const ids = selectReceiptsForStagedFiles({
    receipts, stagedFiles: ['a.js'], repoRoot: REPO, sinceIso: '2026-12-05T10:00:00Z',
  });
  assert.deepEqual(ids, ['new']);
});

test('selectReceiptsForStagedFiles caps trailers at the newest ids', () => {
  const receipts = Array.from({ length: 5 }, (_, i) => ({ actionId: `r-${i}`, target: 'a.js' }));
  const ids = selectReceiptsForStagedFiles({ receipts, stagedFiles: ['a.js'], repoRoot: REPO, maxTrailers: 2 });
  assert.deepEqual(ids, ['r-3', 'r-4']);
});

test('buildTrailerLines refuses ids that could inject extra lines into a commit message', () => {
  assert.deepEqual(buildTrailerLines(['ok-1', 'x\nSigned-off-by: attacker', 'has space']), ['Gate-Receipt: ok-1']);
});

test('addTrailers puts the trailer after the body and before the commented template', () => {
  const message = 'feat: add thing\n\nLonger body.\n\n# Please enter the commit message\n# Lines starting with # are ignored.\n';
  const out = addTrailers(message, ['Gate-Receipt: r-1']);
  assert.equal(
    out,
    'feat: add thing\n\nLonger body.\n\nGate-Receipt: r-1\n\n# Please enter the commit message\n# Lines starting with # are ignored.\n'
  );
});

test('addTrailers does not mistake a subject line like "feat: x" for a trailer block', () => {
  assert.equal(addTrailers('feat: b\n', ['Gate-Receipt: r-1']), 'feat: b\n\nGate-Receipt: r-1\n');
});

test('addTrailers joins an existing trailer block and never duplicates a trailer', () => {
  const message = 'fix: x\n\nSigned-off-by: Igor <i@example.com>\n';
  const once = addTrailers(message, ['Gate-Receipt: r-1']);
  assert.equal(once, 'fix: x\n\nSigned-off-by: Igor <i@example.com>\nGate-Receipt: r-1\n');
  assert.equal(addTrailers(once, ['Gate-Receipt: r-1']), once);
});

test('addTrailers leaves an empty message alone', () => {
  assert.equal(addTrailers('# only comments\n', ['Gate-Receipt: r-1']), '# only comments\n');
  assert.equal(addTrailers('', ['Gate-Receipt: r-1']), '');
});

test('runPrepareCommitMsg adds the receipt trailer that git itself parses', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'commit-gate-receipts-repo-'));
  const git = (args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git(['init', '-q']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  git(['add', 'a.txt']);
  git(['commit', '-q', '-m', 'chore: first']);

  recordReceipt({ actionId: 'gate-abc', toolName: 'Edit', target: 'b.txt', decision: 'allow' });
  recordReceipt({ actionId: 'gate-other', toolName: 'Edit', target: 'c.txt', decision: 'allow' });
  fs.writeFileSync(path.join(repo, 'b.txt'), 'two\n');
  git(['add', 'b.txt']);

  const msgPath = path.join(repo, 'COMMIT_EDITMSG');
  fs.writeFileSync(msgPath, 'feat: b\n\n# comment\n');
  const result = runPrepareCommitMsg(msgPath, { repoRoot: repo });
  assert.deepEqual(result, { changed: true, count: 1 });

  // Commit the message the way git does (comments stripped), then read the trailers back.
  git(['commit', '-q', '--cleanup=strip', '-F', msgPath]);
  const body = git(['log', '-1', '--format=%B']);
  const trailers = execFileSync('git', ['interpret-trailers', '--parse'], { cwd: repo, encoding: 'utf8', input: body });
  assert.equal(trailers.trim(), 'Gate-Receipt: gate-abc');
  fs.rmSync(repo, { recursive: true, force: true });
});

test('runPrepareCommitMsg does nothing when nothing is staged', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'commit-gate-receipts-msg-'));
  const msgPath = path.join(dir, 'msg');
  fs.writeFileSync(msgPath, 'chore: x\n');
  const result = runPrepareCommitMsg(msgPath, { repoRoot: REPO, stagedFiles: [], receipts: [{ actionId: 'r', target: 'a.js' }] });
  assert.equal(result.changed, false);
  assert.equal(fs.readFileSync(msgPath, 'utf8'), 'chore: x\n');
  fs.rmSync(dir, { recursive: true, force: true });
});
