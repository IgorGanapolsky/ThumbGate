'use strict';

// #5622 (2 Dec 2026): a clean commit from a git worktree under macOS /private/tmp was refused as "Commit scan
// incomplete". /private/tmp is reached through the /tmp symlink, so these tests put the worktree behind a symlink
// the same way. The fake key is assembled at run time so this file holds no secret-shaped literal.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const { scanStagedForCommit, git, incompleteReason, scanBudgetMs, scanDiffArgs, createDiffLineScanner, scanFileStream } = require('../scripts/staged-secret-gate');

const FAKE_KEY = ['AKIA', 'IOSFODNN7', 'EXAMPLE'].join('');

function world() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-wt-scan-')));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  const run = (args, cwd = repo) => cp.execFileSync('git', args, { cwd, stdio: 'pipe' });
  run(['init', '-q']);
  run(['config', 'user.email', 'test@example.invalid']);
  run(['config', 'user.name', 'test']);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  run(['add', 'a.txt']);
  run(['commit', '-q', '-m', 'init']);
  // private/tmp -> tmp, like macOS: the worktree is created and used through the symlinked path.
  fs.mkdirSync(path.join(root, 'tmp'));
  fs.mkdirSync(path.join(root, 'private'));
  fs.symlinkSync(path.join(root, 'tmp'), path.join(root, 'private', 'tmp'));
  const wt = path.join(root, 'private', 'tmp', 'wt');
  run(['worktree', 'add', '-q', wt, '-b', 'side']);
  return { root, repo, wt, done: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('a clean commit from a worktree under a symlinked /private/tmp passes the scan', () => {
  const w = world();
  try {
    fs.appendFileSync(path.join(w.wt, 'a.txt'), 'two\n');
    cp.execFileSync('git', ['add', 'a.txt'], { cwd: w.wt });
    for (const [cwd, command] of [
      [w.wt, 'git commit -m "clean change"'],
      [w.repo, `cd ${w.wt} && git commit -m "clean change"`],
      [w.repo, `git -C ${w.wt} commit -m "clean change"`],
      [w.wt, 'git add -A && git commit -m "clean change"'],
    ]) {
      assert.equal(scanStagedForCommit('Bash', { command }, cwd), null, command);
    }
  } finally { w.done(); }
});

test('a planted fake key in the same worktree is still refused', () => {
  const w = world();
  try {
    fs.writeFileSync(path.join(w.wt, 'config.js'), `module.exports = { key: '${FAKE_KEY}' };\n`);
    cp.execFileSync('git', ['add', 'config.js'], { cwd: w.wt });
    const res = scanStagedForCommit('Bash', { command: 'git commit -m "add config"' }, w.wt);
    assert.ok(res && res.detected);
    assert.ok(res.findings.some((f) => f.id !== 'staged_scan_incomplete' && f.path === 'config.js'));
    assert.ok(!res.findings.some((f) => f.id === 'staged_scan_incomplete'));
  } finally { w.done(); }
});

function fakeSpawn(behaviour) {
  const calls = [];
  const spawn = (cmd, args, opts) => {
    calls.push({ args, opts });
    return behaviour(args, opts, calls.length);
  };
  return { spawn, calls };
}

test('git that cannot start is still incomplete (a chained command may create the folder), and the reason says why', () => {
  const enoent = fakeSpawn(() => ({ error: Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }) }));
  const res = git(['diff', '--cached'], path.join(os.tmpdir(), 'tg-missing-folder-5622'), { spawn: enoent.spawn });
  assert.equal(res.incomplete, true);
  assert.match(res.cause, /ENOENT/);
  assert.match(res.cause, /folder missing/);
});

test('the scan turns off the file-system monitor and takes no optional locks', () => {
  const seen = fakeSpawn(() => ({ status: 0, stdout: '' }));
  git(['diff', '--cached'], process.cwd(), { spawn: seen.spawn, now: () => 0, deadline: 20000 });
  assert.ok(seen.calls[0].args.includes('core.fsmonitor=false'));
  assert.equal(seen.calls[0].opts.env.GIT_OPTIONAL_LOCKS, '0');
  assert.equal(seen.calls[0].opts.timeout, 10000, 'one call still stops at 10 s (Cursor allows a hook 10 s)');
});

test('a real time out is still incomplete, names its cause, and does not advise splitting the commit', () => {
  const w = world();
  try {
    fs.appendFileSync(path.join(w.wt, 'a.txt'), 'two\n');
    cp.execFileSync('git', ['add', 'a.txt'], { cwd: w.wt });
    const timedOut = fakeSpawn(() => ({ error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }) }));
    const res = git(['diff', '--cached'], w.wt, { spawn: timedOut.spawn });
    assert.equal(res.incomplete, true);
    assert.match(res.cause, /ran out of time: ETIMEDOUT, \d+ ms, git diff, folder exists/);
    assert.doesNotMatch(incompleteReason([res.cause]), /smaller parts/);
  } finally { w.done(); }
});

test('the scan shares one time budget: each call gets the time left, and a spent budget is incomplete', () => {
  const seen = fakeSpawn(() => ({ status: 0, stdout: '' }));
  git(['diff', '--cached'], process.cwd(), { spawn: seen.spawn, now: () => 10000, deadline: 17000 });
  assert.equal(seen.calls[0].opts.timeout, 7000, 'a later call gets only what is left');
  const spent = git(['diff', '--cached'], process.cwd(), { spawn: seen.spawn, now: () => 17000, deadline: 17000 });
  assert.equal(seen.calls.length, 1, 'git is not started once the budget is spent');
  assert.equal(spent.incomplete, true);
  assert.match(spent.cause, /scan time budget of [\d.]+ s used up/);
  assert.doesNotMatch(incompleteReason([spent.cause]), /smaller parts/);
  assert.match(incompleteReason(['over 500 untracked files']), /smaller parts/);
  assert.match(incompleteReason(['a.bin is over 16 MB', spent.cause]), /a\.bin is over 16 MB; scan time budget/, 'every cause is named');
  const missing = incompleteReason(['git stopped: ENOENT, 1 ms, git diff, folder missing (/x/~a/repo)']);
  assert.match(missing, /literal path/);
  assert.doesNotMatch(missing, /retry it/, 'a retry cannot help a folder the shell has to expand');
});

test('the budget setting stays under the host hook time-out', () => {
  assert.equal(scanBudgetMs({}), 20000);
  assert.equal(scanBudgetMs({ THUMBGATE_COMMIT_SCAN_MS: '30000' }), 30000);
  assert.equal(scanBudgetMs({ THUMBGATE_COMMIT_SCAN_MS: '120000' }), 50000);
  assert.equal(scanBudgetMs({ THUMBGATE_COMMIT_SCAN_MS: '5' }), 20000);
});

test('a lone commit into a shell-expanded folder (~user, glob, braces) is not skipped as missing', () => {
  const w = world();
  try {
    for (const operand of ['~nobody-tg/repo', `${w.root}/private/tmp/w*`, `${w.root}/private/tmp/{wt}`]) {
      const res = scanStagedForCommit('Bash', { command: `git -C ${operand} commit -m x` }, w.repo);
      assert.ok(res && res.findings.some((f) => f.id === 'staged_scan_incomplete'), operand);
    }
    // A plain missing folder in a lone commit still fails by itself and is not refused.
    assert.equal(scanStagedForCommit('Bash', { command: `git -C ${w.root}/nope commit -m x` }, w.repo), null);
  } finally { w.done(); }
});

test('scanStagedForCommit shares the budget across its git calls (a slow git uses it up)', (t) => {
  const w = world();
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-slow-git-'));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  fs.writeFileSync(path.join(bin, 'git'), '#!/bin/sh\nexec sleep 2\n');
  fs.chmodSync(path.join(bin, 'git'), 0o755);
  const saved = { PATH: process.env.PATH, MS: process.env.THUMBGATE_COMMIT_SCAN_MS };
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
  process.env.THUMBGATE_COMMIT_SCAN_MS = '1000';
  try {
    const started = Date.now();
    const res = scanStagedForCommit('Bash', { command: 'git commit -a -m x' }, w.wt);
    const reason = res.findings.find((f) => f.id === 'staged_scan_incomplete').reason;
    // The first call (rev-parse in baseTree) times out and its cause is dropped (listed in the doc's Risks).
    assert.match(reason, /scan time budget of 1 s used up/, 'later calls find the budget spent instead of getting their own');
    assert.ok(Date.now() - started < 3000, 'the whole scan stays near the 1 s budget');
  } finally {
    process.env.PATH = saved.PATH;
    if (saved.MS === undefined) delete process.env.THUMBGATE_COMMIT_SCAN_MS; else process.env.THUMBGATE_COMMIT_SCAN_MS = saved.MS;
    w.done();
  }
});

// Final readiness review: a full output buffer (ENOBUFS) is a size cause, and the combined message keeps both parts.
test('a full git output buffer gets "smaller parts" advice', () => {
  const full = fakeSpawn(() => ({ error: Object.assign(new Error('buffer'), { code: 'ENOBUFS' }) }));
  const res = git(['diff', '--cached'], process.cwd(), { spawn: full.spawn, now: () => 0, deadline: 20000 });
  assert.match(res.cause, /^over 16 MB of changes: ENOBUFS/);
  assert.match(incompleteReason([res.cause]), /smaller parts/);
  assert.equal(scanBudgetMs({ THUMBGATE_COMMIT_SCAN_MS: 'abc' }), 20000);
});

test('a found secret plus an unfinished scan keeps the secret advice and adds the cause', () => {
  const { buildSecretGuardResult } = require('../scripts/gates-engine');
  const res = buildSecretGuardResult({ findings: [
    { id: 'aws_access_key', label: 'AWS access key', source: 'staged-commit', path: 'config.js' },
    { id: 'staged_scan_incomplete', label: 'Commit scan incomplete', source: 'staged-commit', path: null, reason: incompleteReason(['scan time budget of 20 s used up']) },
  ] }, { toolName: 'Bash', toolInput: { command: 'git commit -m x' } });
  assert.match(res.message, /^Blocked because the action appears to expose secret material/);
  assert.match(res.message, /Remove the value/);
  assert.match(res.message, /could not finish checking this commit for secrets/);
});

// #7101: streaming >16 MB staged diffs and added files without ENOBUFS.
test('a >17 MB staged binary/merge commit passes when clean and denies when a secret is added (#7101)', () => {
  const w = world();
  const tmpBefore = new Set(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('tg-diff-scan-')));
  try {
    // 17.5 MB deterministic binary payload (> MAX_BUFFER 16 MB) with mixed bytes including 0x0a.
    const big = Buffer.alloc(17.5 * 1024 * 1024, 0x41);
    for (let i = 0; i < big.length; i += 4096) big[i] = 0x0a;
    fs.writeFileSync(path.join(w.wt, 'clip.mp4'), big);
    cp.execFileSync('git', ['add', 'clip.mp4'], { cwd: w.wt });
    const started = Date.now();
    assert.equal(scanStagedForCommit('Bash', { command: 'git commit -m "merge main with videos"' }, w.wt), null);
    assert.ok(Date.now() - started < 15000, '17.5 MB binary commit should finish well under the 20 s budget');

    // Now add both a separate secret file and a newline-less >64 KiB line with a secret straddling 64 KiB.
    fs.writeFileSync(path.join(w.wt, 'leak.js'), `const k = '${FAKE_KEY}';\n`);
    fs.writeFileSync(path.join(w.wt, 'wide.txt'), `${'x'.repeat(65529)} ${FAKE_KEY} ${'y'.repeat(100)}\n`);
    cp.execFileSync('git', ['add', 'leak.js', 'wide.txt'], { cwd: w.wt });
    const denied = scanStagedForCommit('Bash', { command: 'git commit -m "merge with leak"' }, w.wt);
    assert.ok(denied && denied.detected);
    assert.ok(!denied.findings.some((f) => f.id === 'staged_scan_incomplete'), JSON.stringify(denied.findings));
    assert.ok(denied.findings.some((f) => f.path === 'leak.js'));
    const wideFinding = denied.findings.find((f) => f.path === 'wide.txt');
    assert.ok(wideFinding, 'wide.txt >64 KiB boundary secret should be caught');
    const { matchLines } = require('../scripts/staged-secret-gate');
    const wholeLineFp = matchLines([{ file: 'wide.txt', text: `${'x'.repeat(65529)} ${FAKE_KEY} ${'y'.repeat(100)}` }])[0].fingerprint;
    assert.equal(wideFinding.fingerprint, wholeLineFp, '>64 KiB line must preserve whole-line fingerprint for secret-allow parity');
    // Same whole-line parity through scanFileStream (git add && git commit).
    const fileFindings = [];
    scanFileStream(path.join(w.wt, 'wide.txt'), 'wide.txt', fileFindings, new Set());
    assert.equal(fileFindings.length, 1);
    assert.equal(fileFindings[0].fingerprint, wholeLineFp);
    // Boundary-edge non-secret (key followed by suffix across 64 KiB boundary) + long space runs stay fast & clean.
    fs.writeFileSync(path.join(w.wt, 'edge.txt'), `${'a'.repeat(65515)} ${FAKE_KEY}suffix\n${(`${' '.repeat(65000)}x`).repeat(3)}\n`);
    const edgeFindings = [];
    const edgeStart = Date.now();
    scanFileStream(path.join(w.wt, 'edge.txt'), 'edge.txt', edgeFindings, new Set());
    assert.deepEqual(edgeFindings, [], 'artificial window edge must not manufacture a false-positive word boundary');
    assert.ok(Date.now() - edgeStart < 1500, '192 KiB whitespace-run hashing must stay linear (< 1.5 s)');
    // Surrogate pair (emoji), dot-padded multi-KiB JWT, and >32 KiB oversized JWT overflow fail closed.
    const emojiLine = `${'x'.repeat(65535)}😀 ${FAKE_KEY}`;
    const bigJwt = `eyJ${'A'.repeat(1200)}.${'B'.repeat(1200)}.${'C'.repeat(400)}`;
    const dotJwtLine = `${'x'.repeat(64000)}.${bigJwt} end`;
    fs.writeFileSync(path.join(w.wt, 'emoji.txt'), `${emojiLine}\n${dotJwtLine}\n`);
    const emojiFindings = [];
    scanFileStream(path.join(w.wt, 'emoji.txt'), 'emoji.txt', emojiFindings, new Set());
    assert.equal(emojiFindings.length, 2);
    assert.equal(emojiFindings.find((f) => f.id === 'aws_access_key').fingerprint, matchLines([{ file: 'emoji.txt', text: emojiLine }])[0].fingerprint);
    assert.equal(emojiFindings.find((f) => f.id === 'jwt_token').fingerprint, matchLines([{ file: 'emoji.txt', text: dotJwtLine }])[0].fingerprint);
    fs.writeFileSync(path.join(w.wt, 'huge-jwt.txt'), `eyJ${'A'.repeat(70000)}.${'B'.repeat(1200)}.${'C'.repeat(400)}\n`);
    const hugeRes = scanFileStream(path.join(w.wt, 'huge-jwt.txt'), 'huge-jwt.txt', [], new Set());
    assert.ok(hugeRes.causes.some((c) => /exceeds 32 KB window/.test(c)), 'oversized >64 KiB JWT must fail closed before losing prefix');
    assert.ok(!JSON.stringify(denied).includes(FAKE_KEY), 'secret value must never be echoed');

    const tmpAfter = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('tg-diff-scan-') && !tmpBefore.has(n));
    assert.deepEqual(tmpAfter, [], 'no temp diff directories should remain after scan');
  } finally { w.done(); }
});

test('createDiffLineScanner handles >64 KiB lines with spoofed diff headers, removed binary tails, and exact 64 KiB lines', () => {
  const seen = [];
  const scanner = createDiffLineScanner((file, text) => seen.push({ file, text }));
  const pad = 'a'.repeat(65536 - 513); // positions overlap start at the spoofed header
  const spoofDiff = [
    'diff --git a/big.txt b/big.txt',
    '--- a/big.txt',
    '+++ b/big.txt',
    '@@ -1,2 +1,3 @@',
    `-${'r'.repeat(65536)}diff --git a/fake b/fake`,
    `-${'r'.repeat(65536)}+${FAKE_KEY}`,
    `+${pad}diff --git a/x b/x${'b'.repeat(500)}TAIL_${FAKE_KEY}`,
    `+${'c'.repeat(65535)}`, // exact 64 KiB line including '+' -> single flush
    `+after_spoof=${FAKE_KEY}`,
    '',
  ].join('\n');
  for (let i = 0; i < spoofDiff.length; i += 1024) scanner.push(spoofDiff.slice(i, i + 1024));
  scanner.finish();

  assert.ok(seen.some((e) => e.file === 'big.txt' && e.text.includes(`TAIL_${FAKE_KEY}`)), 'tail secret after spoofed diff header caught');
  assert.ok(seen.some((e) => e.file === 'big.txt' && e.text === `after_spoof=${FAKE_KEY}`), 'following added line still in hunk');
  assert.ok(!seen.some((e) => e.text === FAKE_KEY), 'removed >64 KiB tail starting with + must not false-positive');
  assert.equal(seen.filter((e) => e.text === 'c'.repeat(65535)).length, 1, 'exact 64 KiB line emitted once');
});

test('git add <17.5 MB file> && git commit streams disk files, catches late secrets, and skips symlinks', () => {
  const w = world();
  try {
    const cleanBuf = Buffer.alloc(17.5 * 1024 * 1024, 0x61);
    fs.writeFileSync(path.join(w.wt, 'asset.bin'), cleanBuf);
    fs.symlinkSync('/nonexistent/target', path.join(w.wt, 'link.sym'));
    assert.equal(scanStagedForCommit('Bash', { command: 'git add asset.bin link.sym && git commit -m "add asset"' }, w.wt), null);

    fs.appendFileSync(path.join(w.wt, 'asset.bin'), `\nconst leaked = '${FAKE_KEY}';\n`);
    const denied = scanStagedForCommit('Bash', { command: 'git add asset.bin && git commit -m "add leak"' }, w.wt);
    assert.ok(denied && denied.detected);
    assert.ok(denied.findings.some((f) => f.path === 'asset.bin' && f.id === 'aws_access_key'));
    assert.ok(!denied.findings.some((f) => f.id === 'staged_scan_incomplete'));

    // Expired deadline before scanFileStream fails closed immediately.
    const timed = scanFileStream(path.join(w.wt, 'asset.bin'), 'asset.bin', [], new Set(), { deadline: 1000, now: () => 1000 });
    assert.ok(timed.causes.some((c) => /scan time budget/.test(c)));
  } finally { w.done(); }
});

test('scanDiffArgs fails closed on mid-write ENOSPC, stderr ENOBUFS, oversize caps, and falls back on low/unwritable temp space', () => {
  const w = world();
  try {
    // 1. Mid-write ENOSPC with preceding CRLF warnings still routes to TMPDIR advice, not git status.
    const enospcSpawn = fakeSpawn(() => ({
      status: 128,
      stderr: `${'warning: CRLF will be replaced by LF\n'.repeat(10)}fatal: write failure on standard output: No space left on device\n`,
    }));
    const enospc = scanDiffArgs(['diff', '--cached'], w.wt, { spawn: enospcSpawn.spawn, isRepo: true });
    assert.equal(enospc.causes.length, 1);
    assert.match(enospc.causes[0], /No space left on device/);
    const enospcMsg = incompleteReason(enospc.causes);
    assert.match(enospcMsg, /TMPDIR/);
    assert.doesNotMatch(enospcMsg, /git status/);

    // 2. stderr ENOBUFS reports stderr buffer (not "over 16 MB of changes").
    const errBuf = scanDiffArgs(['diff', '--cached'], w.wt, {
      spawn: fakeSpawn(() => ({ error: Object.assign(new Error('stderr full'), { code: 'ENOBUFS' }) })).spawn,
      isRepo: true,
    });
    assert.match(errBuf.causes[0], /git stderr exceeded 1 MB buffer/);
    assert.doesNotMatch(incompleteReason(errBuf.causes), /smaller parts/);

    // 3. Non-zero exit with unknown isRepo (rev-parse timed out) fails closed.
    const unknownRepo = scanDiffArgs(['diff', '--cached'], w.wt, {
      spawn: fakeSpawn(() => ({ status: 128, stderr: 'fatal: corrupt index' })).spawn,
      isRepo: null,
    });
    assert.equal(unknownRepo.causes.length, 1);

    // 4. Small maxStreamBytes override formats KB (not 0 MB) and triggers "smaller parts".
    fs.writeFileSync(path.join(w.wt, 'medium.txt'), 'a'.repeat(8192));
    cp.execFileSync('git', ['add', 'medium.txt'], { cwd: w.wt });
    const overCap = scanDiffArgs(['diff', '--cached', '-U0', '--text'], w.wt, { maxStreamBytes: 4096, isRepo: true });
    assert.match(overCap.causes[0], /over 4 KB/);
    assert.match(incompleteReason(overCap.causes), /smaller parts/);

    // 5. High minTmpFreeBytes and regular-file tmpRoot (ENOTDIR) fall back cleanly for <=16 MB diffs.
    fs.writeFileSync(path.join(w.wt, 'fb.js'), `const k = '${FAKE_KEY}';\n`);
    cp.execFileSync('git', ['add', 'fb.js'], { cwd: w.wt });
    const lowSpace = scanDiffArgs(['diff', '--cached', '-U0', '--text'], w.wt, { minTmpFreeBytes: Number.MAX_SAFE_INTEGER, isRepo: true });
    assert.deepEqual(lowSpace.causes, []);
    assert.ok(lowSpace.findings.some((f) => f.path === 'fb.js'));
    const notDir = scanDiffArgs(['diff', '--cached', '-U0', '--text'], w.wt, { tmpRoot: path.join(w.wt, 'a.txt'), isRepo: true });
    assert.deepEqual(notDir.causes, []);
    assert.ok(notDir.findings.some((f) => f.path === 'fb.js'));
    // In-memory fallback fails closed on unexpected git exit, but stays benign for non-repo/pathspec errors.
    const fbErr = scanDiffArgs(['diff', '--cached'], w.wt, { minTmpFreeBytes: Number.MAX_SAFE_INTEGER, spawn: fakeSpawn(() => ({ status: 128, stderr: 'fatal: corrupt object' })).spawn, isRepo: true });
    assert.ok(fbErr.causes.some((c) => /corrupt object/.test(c)));
    const fbBenign = scanDiffArgs(['diff', '--cached'], w.wt, { minTmpFreeBytes: Number.MAX_SAFE_INTEGER, spawn: fakeSpawn(() => ({ status: 128, stderr: 'fatal: not a git repository' })).spawn, isRepo: false });
    assert.deepEqual(fbBenign.causes, []);

    // 6. Folder name containing "MB" must not trigger "smaller parts" advice.
    const dirMb = incompleteReason(['git ran out of time: ETIMEDOUT, 10000 ms, git diff, folder exists (/tmp/10 MB fixture)']);
    assert.doesNotMatch(dirMb, /smaller parts/);
  } finally { w.done(); }
});

test('an inline source map (base64 data URI of any size) does not make a clean commit "incomplete", and secrets near it are still found', () => {
  const w = world();
  try {
    const map = Buffer.from(JSON.stringify({ version: 3, sources: ['a.js'], mappings: 'AAAA,'.repeat(40000) })).toString('base64');
    assert.ok(map.startsWith('eyJ') && map.length > 130000 && !/[+/=.]/.test(map), 'fixture: one long dotless run starting eyJ');
    const bundle = `console.log(1);\n//# sourceMappingURL=data:application/json;base64,${map}\n`;
    fs.writeFileSync(path.join(w.wt, 'bundle.js'), bundle);
    cp.execFileSync('git', ['add', 'bundle.js'], { cwd: w.wt });
    assert.equal(scanStagedForCommit('Bash', { command: 'git commit -m "bundle"' }, w.wt), null, 'staged clean bundle passes');
    const found = [];
    const res = scanFileStream(path.join(w.wt, 'bundle.js'), 'bundle.js', found, new Set());
    assert.deepEqual(found, []);
    assert.ok(!res || !res.causes || res.causes.length === 0, 'no overflow cause for a data URI');

    // A real secret on the next line of the same file is still caught.
    fs.writeFileSync(path.join(w.wt, 'bundle.js'), `${bundle}const key = '${FAKE_KEY}';\n`);
    cp.execFileSync('git', ['add', 'bundle.js'], { cwd: w.wt });
    const denied = scanStagedForCommit('Bash', { command: 'git commit -m "bundle"' }, w.wt);
    assert.ok(denied && denied.findings.some((f) => f.id === 'aws_access_key' && f.path === 'bundle.js'));

    // The same long run NOT behind `base64,` still fails closed (could be a huge JWT header).
    fs.writeFileSync(path.join(w.wt, 'token.txt'), `token=${map}\n`);
    const tokenRes = scanFileStream(path.join(w.wt, 'token.txt'), 'token.txt', [], new Set());
    assert.ok(tokenRes.causes.some((c) => /exceeds 32 KB window/.test(c)), 'long eyJ run outside a data URI stays incomplete');
  } finally { w.done(); }
});

test('a normal-length JWT right after base64, is still found when it crosses a 64 KiB window', () => {
  const w = world();
  try {
    const jwt = `eyJ${'A'.repeat(1200)}.${'B'.repeat(1200)}.${'C'.repeat(400)}`;
    const line = `${'x'.repeat(63000)} base64,${jwt} end`;
    fs.writeFileSync(path.join(w.wt, 'jwt.txt'), `${line}\n`);
    const found = [];
    scanFileStream(path.join(w.wt, 'jwt.txt'), 'jwt.txt', found, new Set());
    assert.ok(found.some((f) => f.id === 'jwt_token'), 'JWT behind base64, must still be reported');
  } finally { w.done(); }
});

test('an inline source map that starts late in a scan window still passes, and a JWT carried next to it is still found', () => {
  const w = world();
  try {
    const map = Buffer.from(JSON.stringify({ version: 3, mappings: 'AAAA,'.repeat(40000) })).toString('base64');
    const jwt = `eyJ${'A'.repeat(1200)}.${'B'.repeat(1200)}.${'C'.repeat(400)}`;
    for (const pad of [40000, 60000, 63500, 64100]) {
      fs.writeFileSync(path.join(w.wt, 'late.js'), `${' '.repeat(pad)}//# sourceMappingURL=data:application/json;base64,${map}\n`);
      const res = scanFileStream(path.join(w.wt, 'late.js'), 'late.js', [], new Set());
      assert.ok(!res || !res.causes || res.causes.length === 0, `no overflow for a source map after ${pad} spaces`);
      fs.writeFileSync(path.join(w.wt, 'late2.js'), `${' '.repeat(pad)}//# sourceMappingURL=data:application/json;base64,${map}\n${jwt}\n`);
      const found = [];
      scanFileStream(path.join(w.wt, 'late2.js'), 'late2.js', found, new Set());
      assert.ok(found.some((f) => f.id === 'jwt_token'), `JWT on the next line still found (${pad})`);
    }
  } finally { w.done(); }
});

test('the temp file never grows past the size cap, and the scan refuses', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const d = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'tg-cap-'));
  const git = (...a) => require('node:child_process').execFileSync('git', a, { cwd: d });
  git('init', '-q');
  fs.writeFileSync(path.join(d, 'big.txt'), 'plain line of text for the size test\n'.repeat(60000));
  git('add', 'big.txt');
  const cap = 64 * 1024;
  const real = fs.fstatSync;
  let largest = 0;
  fs.fstatSync = (fd, ...rest) => { const stat = real(fd, ...rest); if (stat.isFile()) largest = Math.max(largest, stat.size); return stat; };
  try {
    const result = require('../scripts/staged-secret-gate').scanDiffArgs(['diff', '--cached', '-U0', '--text'], d, { maxStreamBytes: cap, isRepo: true });
    assert.match(result.causes.join(' '), /diff output is over 64 KB/);
    assert.ok(largest <= cap, `temp file reached ${largest} bytes`);
  } finally {
    fs.fstatSync = real;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test('a timed-out scan leaves no git process behind', { skip: process.platform === 'win32' }, () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const d = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'tg-slow-git-'));
  const pidFile = path.join(d, 'pid');
  // A stand-in git that never finishes, and records which process it is.
  fs.writeFileSync(path.join(d, 'git'), `#!/bin/sh\ncase "$*" in *diff*) echo $$ > '${pidFile}'; exec sleep 30;; esac\n`, { mode: 0o755 });
  const before = process.env.PATH;
  process.env.PATH = d + path.delimiter + before;
  const alive = (pid) => {
    try { process.kill(pid, 0); } catch { return false; }
    try { return !/^State:\s+Z/m.test(fs.readFileSync(`/proc/${pid}/status`, 'utf8')); } catch { return true; }
  };
  try {
    const result = require('../scripts/staged-secret-gate').scanDiffArgs(['diff', '--cached'], d, { deadline: Date.now() + 2000, isRepo: true });
    assert.match(result.causes.join(' '), /git ran out of time/);
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    for (let i = 0; i < 40 && alive(pid); i += 1) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    assert.equal(alive(pid), false, `git process ${pid} is still running`);
  } finally {
    process.env.PATH = before;
    fs.rmSync(d, { recursive: true, force: true });
  }
});
