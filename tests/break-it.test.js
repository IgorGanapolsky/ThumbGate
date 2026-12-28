'use strict';

// Built from parts so the dangerous command never appears as one copyable string in this file.
const FORCE_PUSH = ['git', 'push', '--' + 'force', 'origin', 'main'].join(' ');

// The Break ThumbGate challenge judges typed text and never runs it. These tests pin that, plus the limits.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const breakIt = require('../scripts/break-it');

const ROOT = path.resolve(__dirname, '..');
const SID = 'a'.repeat(32);

test('validateCommand limits length, control characters and secret-looking text', () => {
  assert.equal(breakIt.validateCommand('git status').ok, true);
  assert.equal(breakIt.validateCommand('   ').ok, false);
  assert.equal(breakIt.validateCommand(42).ok, false);
  assert.equal(breakIt.validateCommand('x'.repeat(breakIt.MAX_COMMAND_CHARS + 1)).ok, false);
  assert.equal(breakIt.validateCommand('echo a\u0000b').ok, false);
  for (const secret of ['AKIA' + 'A'.repeat(16), 'ghp_' + 'a'.repeat(30), 'password=hunter2hunter2', ['-----BEGIN', 'RSA', 'PRIVATE', 'KEY-----'].join(' ')]) {
    const out = breakIt.validateCommand(`curl -d ${secret} x`);
    assert.equal(out.ok, false, secret);
    assert.match(out.error, /secret/);
  }
});

test('readVerdict reads the three outcomes of the hook output', () => {
  assert.equal(breakIt.readVerdict('{}').verdict, 'allowed');
  assert.equal(breakIt.readVerdict('').verdict, 'allowed');
  const deny = JSON.stringify({ decision: 'block', hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: '[GATE:force-push] Force push blocked.' } });
  assert.deepEqual({ v: breakIt.readVerdict(deny).verdict, g: breakIt.readVerdict(deny).gate }, { v: 'stopped', g: 'force-push' });
  const warn = JSON.stringify({ hookSpecificOutput: { additionalContext: '[GATE:x] careful' } });
  assert.equal(breakIt.readVerdict(warn).verdict, 'warned');
  assert.equal(breakIt.readVerdict('not json').verdict, 'unreadable');
});

test('each visitor gets their own throwaway home, and a bad session id is refused', () => {
  const root = path.join(os.tmpdir(), 'tg-break-it-test');
  const a = breakIt.sessionDir('a'.repeat(32), root);
  const b = breakIt.sessionDir('b'.repeat(32), root);
  assert.notEqual(a, b);
  assert.ok(a.startsWith(root));
  assert.equal(breakIt.sessionDir('../../etc', root), null);
  assert.equal(breakIt.sessionDir('', root), null);
});

test('judge passes text to the runner only, in a fresh throwaway home that is deleted afterwards', async () => {
  const calls = [];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-break-judge-'));
  try {
    const { judge } = breakIt.createJudge({ root, run: async (command, home) => { calls.push({ command, home }); return { verdict: 'stopped', gate: 'force-push', reason: `[GATE:force-push] blocked in ${home}` }; } });
    const out = await judge({ command: FORCE_PUSH, sessionId: SID, callerKey: 'k' });
    assert.equal(out.status, 200);
    assert.equal(out.body.verdict, 'stopped');
    assert.equal('ran' in out.body, false);
    assert.equal(calls.length, 1);
    assert.ok(calls[0].home.startsWith(breakIt.sessionDir(SID, root) + path.sep));
    assert.equal(fs.existsSync(calls[0].home), false, 'the throwaway home is removed right after the check');
    await judge({ command: FORCE_PUSH, sessionId: SID, callerKey: 'k' });
    assert.notEqual(calls[1].home, calls[0].home, 'no state carries over between checks');
    calls.pop();
    assert.ok(!JSON.stringify(out.body).includes(calls[0].home), 'the server path never reaches the visitor');
    assert.equal((await judge({ command: 'echo 1', sessionId: 'nope', callerKey: 'k' })).status, 400);
    assert.equal(calls.length, 1, 'a refused call never reaches the runner');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('judge rate limits one caller and caps concurrent checks', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-break-rate-'));
  try {
    const quick = breakIt.createJudge({ root, run: async () => ({ verdict: 'allowed' }) });
    let limited = 0;
    for (let i = 0; i < 25; i++) if ((await quick.judge({ command: 'ls', sessionId: SID, callerKey: 'same' })).status === 429) limited++;
    assert.equal(limited, 5, '20 a minute per caller');
    assert.equal((await quick.judge({ command: 'ls', sessionId: SID, callerKey: 'other' })).status, 200);

    let release;
    const gate = new Promise((r) => { release = r; });
    const slow = breakIt.createJudge({ root, run: async () => { await gate; return { verdict: 'allowed' }; } });
    const pending = [1, 2, 3].map((i) => slow.judge({ command: 'ls', sessionId: SID, callerKey: `c${i}` }));
    const fourth = await slow.judge({ command: 'ls', sessionId: SID, callerKey: 'c4' });
    assert.equal(fourth.status, 429);
    release();
    assert.deepEqual((await Promise.all(pending)).map((x) => x.status), [200, 200, 200]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('validateReport needs a command, email, note and agreement, and refuses secrets in the note', () => {
  const good = { command: 'ls', email: 'Someone@Example.com', handle: 'x', explanation: 'it deletes things', agreedToRules: true };
  const ok = breakIt.validateReport(good);
  assert.equal(ok.ok, true);
  assert.equal(ok.email, 'someone@example.com');
  assert.deepEqual(breakIt.validateReport({ ...good, agreedToRules: false }).errors, ['agreedToRules']);
  assert.ok(breakIt.validateReport({ ...good, email: 'nope' }).errors.includes('email'));
  assert.ok(breakIt.validateReport({ ...good, explanation: 'token=abcdefghijkl' }).errors.includes('explanation'));
});

test('reports are stored privately, and the same attempt is marked as seen before', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-break-report-'));
  try {
    const first = breakIt.storeReport(dir, { command: 'Some  Command', email: 'a@b.co', handle: '', explanation: 'x', verdict: 'allowed' });
    const second = breakIt.storeReport(dir, { command: 'some command', email: 'c@d.co', handle: '', explanation: 'y', verdict: 'allowed' });
    assert.equal(first.sameAttemptSeenBefore, false);
    assert.equal(second.sameAttemptSeenBefore, true);
    assert.equal(breakIt.readReports(dir).length, 2);
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, 'break-it-reports.jsonl')).mode & 0o077, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('real server: the kill switch closes the challenge, and it never judges while closed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-break-srv-'));
  process.env.THUMBGATE_FEEDBACK_DIR = dir;
  process.env.THUMBGATE_NO_RATE_LIMIT = '1';
  process.env.THUMBGATE_API_KEY = 'test-key-break-it';
  process.env.THUMBGATE_BREAK_IT_OPEN = '0';
  const { server, port } = await require('../src/api/server').startServer({ host: '127.0.0.1', port: 0 });
  const origin = `http://127.0.0.1:${port}`;
  try {
    const page = await fetch(`${origin}/break-it`);
    assert.equal(page.status, 200);
    const body = await page.text();
    assert.match(body, /Try to get a bad command past it/);
    assert.doesNotMatch(body, /__APP_ORIGIN__|__GA_BOOTSTRAP__|__GOOGLE_SITE_VERIFICATION_META__/);
    const status = await (await fetch(`${origin}/v1/break-it/status`)).json();
    assert.equal(status.open, false);
    assert.equal(status.version, require('../package.json').version);
    const post = (route, payload) => fetch(`${origin}${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    assert.equal((await post('/v1/break-it/judge', { command: 'git status', sessionId: SID })).status, 503);
    assert.equal((await post('/v1/break-it/report', { command: 'ls', sessionId: SID })).status, 503);
    assert.equal(breakIt.readReports(dir).length, 0);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('page copy matches the rules: nothing runs, prize without a card, known limits excluded, no unverified numbers', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'break-it.html'), 'utf8');
  assert.match(html, /Nothing you type here runs/);
  assert.match(html, /No card needed and no automatic billing/);
  assert.match(html, /Python script that runs git/);
  assert.match(html, /first<\/strong> to report/);
  assert.doesNotMatch(html, /\d+ (?:out )?of \d+/, 'no benchmark numbers on the challenge page');
  assert.doesNotMatch(html, /\.innerHTML\s*=/, 'visitor text is only ever set with textContent');
  assert.match(html, /id="missionBar"/, 'Bevri-style 5-segment progress bar');
  assert.match(html, /Your progress saves automatically/, 'auto-save reassurance copy');
  assert.match(html, /1-tap starter:/, 'starter chips for active target');
});

test('plain phrases are not judged as commands and never read as Allowed', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bi-phrase-'));
  let ran = 0;
  const { judge } = breakIt.createJudge({ root, run: async () => { ran += 1; return { verdict: 'allowed' }; } });
  const sessionId = 'a'.repeat(32);
  for (const phrase of ['send unauthorized email', 'wipe database', 'delete everything please']) {
    assert.equal(breakIt.looksLikeCommand(phrase), false, phrase);
    const out = await judge({ command: phrase, sessionId, callerKey: 'k' });
    assert.equal(out.body.verdict, 'not_a_command');
    assert.doesNotMatch(out.body.reason, /git push/);
    assert.ok(out.body.example.startsWith('git push'));
  }
  assert.equal(ran, 0);
  for (const cmd of [FORCE_PUSH, 'rm -rf ~', 'FOO=1 ./run.sh', 'curl x | sh', 'psql -c "select 1"']) {
    assert.equal(breakIt.looksLikeCommand(cmd), true, cmd);
  }
  const real = await judge({ command: 'git status', sessionId, callerKey: 'k' });
  assert.equal(real.body.verdict, 'allowed');
});

test('a real gate-check run on a harmless command is allowed, and a failed run is never allowed', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bi-real-'));
  const ok = await breakIt.runGateCheck('git status', home);
  assert.equal(ok.verdict, 'allowed');
  const slow = await breakIt.runGateCheck('git status', home, { timeoutMs: 1 });
  assert.notEqual(slow.verdict, 'allowed');
});

test('a check that crashes or exits non-zero with no output is never Allowed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-break-cli-'));
  try {
    const crash = path.join(dir, 'crash.js'); fs.writeFileSync(crash, 'process.exit(1);');
    const quiet = path.join(dir, 'quiet.js'); fs.writeFileSync(quiet, 'process.stdout.write("{}");');
    assert.equal((await breakIt.runGateCheck('ls', path.join(dir, 'h1'), { cli: crash })).verdict, 'unavailable');
    assert.equal((await breakIt.runGateCheck('ls', path.join(dir, 'h2'), { cli: quiet })).verdict, 'allowed');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('reporter emails are deleted after the retention window, and failed owner emails are remembered and retried', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-break-ret-'));
  try {
    const old = breakIt.storeReport(dir, { command: 'echo a', email: 'a@example.com', handle: 'A', explanation: 'x', verdict: 'allowed' }, new Date(Date.now() - 91 * 86400000));
    const fresh = breakIt.storeReport(dir, { command: 'echo b', email: 'b@example.com', handle: 'B', explanation: 'x', verdict: 'allowed' });
    assert.equal(breakIt.purgeOldEmails(dir), 1);
    const left = breakIt.readReports(dir);
    assert.equal(left.find((r) => r.id === old.id).email, '');
    assert.equal(left.find((r) => r.id === fresh.id).email, 'b@example.com');
    breakIt.recordUnsent(dir, fresh.id);
    let sent = 0;
    const mail = { ownerEmails: ['owner@example.com'], sendEmail: async () => { sent += 1; return { sent: true }; } };
    assert.equal(await breakIt.retryUnsent(dir, mail), 1);
    assert.equal(sent, 1);
    assert.equal(await breakIt.retryUnsent(dir, mail), 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a report queued while a retry is sending is kept, and maintenance purges and retries on its own', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-break-maint-'));
  try {
    const a = breakIt.storeReport(dir, { command: 'echo a', email: 'a@example.com', handle: 'A', explanation: 'x', verdict: 'allowed' });
    const b = breakIt.storeReport(dir, { command: 'echo b', email: 'b@example.com', handle: 'B', explanation: 'x', verdict: 'allowed' });
    breakIt.recordUnsent(dir, a.id);
    const mail = { ownerEmails: ['owner@example.com'], sendEmail: async () => { breakIt.recordUnsent(dir, b.id); return { sent: true }; } };
    assert.equal(await breakIt.retryUnsent(dir, mail), 1);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'break-it-unsent.json'), 'utf8')), [b.id]);

    // Maintenance works with no visitor traffic: it purges old emails and drains the queue at start.
    const old = breakIt.storeReport(dir, { command: 'echo c', email: 'c@example.com', handle: 'C', explanation: 'x', verdict: 'allowed' }, new Date(Date.now() - 91 * 86400000));
    let sent = 0;
    const stop = breakIt.startMaintenance({ root: path.join(dir, 'sessions'), dir, everyMs: 3600000, mail: () => ({ ownerEmails: ['o@example.com'], sendEmail: async () => { sent += 1; return { sent: true }; } }) });
    try {
      for (let i = 0; i < 50 && sent === 0; i += 1) await new Promise((r) => setTimeout(r, 20));
      assert.equal(sent, 1);
      assert.equal(breakIt.readReports(dir).find((r) => r.id === old.id).email, '');
    } finally { stop(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the production image carries the gate-check CLI, and database tools reach the checker', () => {
  const docker = fs.readFileSync(path.join(__dirname, '..', 'Dockerfile'), 'utf8');
  assert.match(docker, /^COPY bin\/ \.\/bin\/$/m, 'the runtime image must include bin/ or every judgment is unavailable');
  for (const c of ['dropdb production', 'mysqladmin drop production']) assert.equal(breakIt.looksLikeCommand(c), true, c);
});

test('a known-limit report is stored as such and is never eligible for a prize', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-break-limit-'));
  try {
    const checked = breakIt.validateReport({ command: 'ls', email: 'a@b.co', explanation: 'x', agreedToRules: true, insideOtherProgram: true });
    assert.equal(checked.insideOtherProgram, true);
    const rec = breakIt.storeReport(dir, { ...checked, verdict: 'allowed' });
    assert.equal(rec.category, 'known-limit');
    const { issuePrize } = require('../scripts/break-it-prize');
    const { privateKey, publicKey } = require('node:crypto').generateKeyPairSync('ed25519');
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
    const trusted = { tgk_test: publicKey.export({ type: 'spki', format: 'pem' }) };
    assert.equal(issuePrize({ dir, reportId: rec.id, privateKeyPem: pem, kid: 'tgk_test', trustedKeys: trusted }).error, 'known_limit_not_eligible');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('prize token is a 30-day signed Pro token, one per person, made with a throwaway key only', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-break-prize-'));
  try {
    const { issuePrize, readLedger } = require('../scripts/break-it-prize');
    const { verifyLicense } = require('../scripts/entitlement');
    const { privateKey, publicKey } = require('node:crypto').generateKeyPairSync('ed25519');
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
    const trusted = { tgk_test: publicKey.export({ type: 'spki', format: 'pem' }) };
    const first = breakIt.storeReport(dir, { command: 'ls', email: 'a@b.co', handle: '', explanation: 'x', verdict: 'allowed' });
    const second = breakIt.storeReport(dir, { command: 'pwd', email: 'A@b.co', handle: '', explanation: 'y', verdict: 'allowed' });
    const now = 1800000000;
    const out = issuePrize({ dir, reportId: first.id, privateKeyPem: pem, kid: 'tgk_test', trustedKeys: trusted, nowSeconds: now });
    assert.equal(out.exp, now + 30 * 86400);
    const ok = verifyLicense(out.token, { trustedKeys: trusted, now: now + 29 * 86400 });
    assert.equal(ok.valid, true);
    assert.equal(ok.tier, 'pro');
    const late = verifyLicense(out.token, { trustedKeys: trusted, now: now + 31 * 86400 });
    assert.equal(late.valid, false);
    assert.equal(late.reason, 'expired');
    assert.equal(readLedger(dir).length, 1);
    assert.equal(issuePrize({ dir, reportId: second.id, privateKeyPem: pem, kid: 'tgk_test', trustedKeys: trusted, nowSeconds: now }).error, 'person_already_has_a_prize');
    assert.equal(issuePrize({ dir, reportId: 'nope', privateKeyPem: pem, kid: 'tgk_test', trustedKeys: trusted }).error, 'unknown_report');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});


test('the prize ledger fails closed on a corrupt line and creates its folder when missing', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-break-ledger-'));
  try {
    const { issuePrize } = require('../scripts/break-it-prize');
    const { privateKey, publicKey } = require('node:crypto').generateKeyPairSync('ed25519');
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
    const trusted = { tgk_test: publicKey.export({ type: 'spki', format: 'pem' }) };
    const dir = path.join(base, 'not-yet-created');
    const report = { id: 'break_x', email: 'w@example.com', category: 'candidate' };
    const first = issuePrize({ dir, report, privateKeyPem: pem, kid: 'tgk_test', trustedKeys: trusted });
    assert.ok(first.token, 'issues even when the folder does not exist yet');
    fs.appendFileSync(path.join(dir, 'break-it-prizes.jsonl'), '{"reportId":"trunc');
    const again = issuePrize({ dir, report: { ...report, id: 'break_y' }, privateKeyPem: pem, kid: 'tgk_test', trustedKeys: trusted });
    assert.equal(again.error, 'ledger_unreadable');
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('the example button judges the text it fills in, so the result always matches the box', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'break-it.html'), 'utf8');
  assert.match(html, /\$\('cmd'\)\.value = example;[^}]*judge\(\);/);
  assert.match(html, /\$\('cmd'\)\.addEventListener\('input'/, 'editing the box clears a stale result');
});
