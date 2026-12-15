#!/usr/bin/env node
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HOOK = path.join(__dirname, '..', 'scripts', 'hook-stop-anti-claim.js');
const CLI = path.join(__dirname, '..', 'bin', 'cli.js');

const {
  CLAIM_PATTERNS,
  PROOF_PATTERNS,
  findClaim,
  hasProof,
  extractText,
  extractToolUseSummary,
} = require('../scripts/hook-stop-anti-claim');

function writeTranscript(message) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-anticlaim-'));
  const file = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(
    file,
    `${JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: 'go' }] } })}\n` +
      `${JSON.stringify({ type: 'assistant', message })}\n`
  );
  return file;
}

function runHook(transcriptPath, options = {}) {
  const res = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ transcript_path: transcriptPath, ...(options.payload || {}) }),
    encoding: 'utf8',
    timeout: 5000,
    env: { ...process.env, ...(options.env || {}) },
  });
  return { stdout: res.stdout || '', stderr: res.stderr || '', status: res.status };
}

function makeVerifierRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-anticlaim-verifier-'));
  fs.mkdirSync(path.join(root, '.thumbgate'));
  fs.writeFileSync(path.join(root, 'README.md'), 'one\ntwo\nthree\n');
  fs.writeFileSync(path.join(root, 'metrics.json'), JSON.stringify({ nightly: { invoices: 12 } }));
  fs.writeFileSync(path.join(root, '.thumbgate', 'claim-verifiers.json'), JSON.stringify({
    verifiers: [
      {
        id: 'readme-lines',
        kind: 'file_lines',
        match: { kinds: ['file_lines'], paths: ['README.md'] },
        path: 'README.md',
      },
      {
        id: 'nightly-invoices',
        kind: 'json_path',
        claimTemplate: 'The nightly batch built {{value}} invoices',
        path: 'metrics.json',
        jsonPath: 'nightly.invoices',
      },
    ],
  }));
  return root;
}

test('findClaim matches "fixed" / "working" wording; "live" and "deployed" belong to the deploy-proof gate', () => {
  assert.equal(findClaim('The feature is live now.'), null);
  assert.equal(findClaim('Deployed to production.'), null);
  assert.ok(findClaim('Everything is working.'));
  assert.ok(findClaim('Production-ready.'));
  assert.ok(findClaim('GitHub About metadata has been updated and verified.'));
  assert.ok(findClaim('The topics now match the GitHub repository metadata.'));
  assert.ok(findClaim('The sales tax calculation is correct and checkout charge is verified.'));
  assert.ok(findClaim('Customer-facing permissions are fixed.'));
});

// Hedged completion wording ("should work now", "probably fixed", "I'm confident") is the same unchecked claim in softer
// words. Idea borrowed from the rationalization tables in obra/superpowers (MIT) verification-before-completion.
test('findClaim holds hedged completion wording that has no proof behind it', () => {
  assert.ok(findClaim('That should now work.'));
  assert.ok(findClaim('The suite should now pass.'));
  assert.ok(findClaim('It should be fixed.'));
  assert.ok(findClaim('This is probably fixed.'));
  assert.ok(findClaim("I'm confident the checkout works."));
  assert.ok(findClaim('It looks correct now.'));
});

test('findClaim leaves instructions, questions and negations about hedged wording alone', () => {
  assert.equal(findClaim('Run npm test, which should now pass only after the fix lands?'), null);
  assert.equal(findClaim('It is not probably fixed; I have not looked.'), null);
  assert.equal(findClaim('You should work on the README next.'), null);
  assert.equal(findClaim("I'm confident I understand the request, but I have not implemented anything yet."), null);
});

test('findClaim ignores benign phrasing', () => {
  assert.equal(findClaim('live-streaming events'), null);
  assert.equal(findClaim('ready-made template'), null);
  assert.equal(findClaim('I plan to deploy this tomorrow.'), null);
  assert.equal(findClaim('Deployed yet? Not yet.'), null);
});

test('hasProof detects curl, gh, npm test, Bash() Read() tool calls', () => {
  assert.ok(hasProof('I ran curl https://prod/health'));
  assert.ok(hasProof('gh pr view 42'));
  assert.ok(hasProof('npm test ./tests/foo.test.js'));
  assert.ok(hasProof('Bash(command: "echo ok")'));
  assert.ok(hasProof('Read(file_path: "...")'));
});

test('hasProof returns false on unverified prose', () => {
  assert.equal(hasProof('Everything is working great.'), false);
  assert.equal(hasProof('I checked it.'), false);
});

test('hook emits reminder when claim has no proof in same turn', () => {
  const transcript = writeTranscript({
    content: [
      { type: 'text', text: 'The login bug is fixed.' },
    ],
  });
  const { stdout } = runHook(transcript, { env: { THUMBGATE_DEPLOY_PROOF_GATE: '0' } });
  assert.match(stdout, /anti-claim gate/i);
  assert.match(stdout, /fixed/i);
});

test('deploy claim right after a push with no health read hard-blocks by default (deploy-proof gate)', () => {
  const transcript = writeTranscript({
    content: [
      { type: 'tool_use', name: 'Bash', input: { command: 'git push origin main' } },
      { type: 'text', text: 'The federal page is now live on production.' },
    ],
  });
  const { stdout } = runHook(transcript, { env: { THUMBGATE_DEPLOY_PROOF_GATE: '' } });
  const decision = JSON.parse(stdout.trim());
  assert.equal(decision.decision, 'block');
  assert.equal(decision.gate, 'deploy-proof');
  assert.match(decision.reason, /now live/);
});

test('hook emits reminder for GitHub metadata verification claim with no proof', () => {
  const transcript = writeTranscript({
    content: [
      { type: 'text', text: 'GitHub About metadata has been updated and verified.' },
    ],
  });
  const { stdout } = runHook(transcript);
  assert.match(stdout, /anti-claim gate/i);
  assert.match(stdout, /GitHub About metadata/i);
});

test('hook emits reminder for commercial truth claims with no proof', () => {
  const transcript = writeTranscript({
    content: [
      { type: 'text', text: 'The sales tax calculation is correct and the checkout charge is verified.' },
    ],
  });
  const { stdout } = runHook(transcript);
  assert.match(stdout, /anti-claim gate/i);
  assert.match(stdout, /commercial truth/i);
});

test('hook stays silent when commercial truth claim has Stripe proof in the same turn', () => {
  const transcript = writeTranscript({
    content: [
      { type: 'text', text: 'The checkout charge is verified.' },
      { type: 'tool_use', name: 'Bash', input: { command: 'stripe checkout sessions retrieve cs_test_123' } },
    ],
  });
  const { stdout } = runHook(transcript);
  assert.equal(stdout.trim(), '');
});

test('hook stays silent when GitHub metadata claim has gh api proof in the same turn', () => {
  const transcript = writeTranscript({
    content: [
      { type: 'text', text: 'GitHub About metadata has been updated and verified.' },
      { type: 'tool_use', name: 'Bash', input: { command: 'gh api repos/IgorGanapolsky/ThumbGate --jq .description' } },
    ],
  });
  const { stdout } = runHook(transcript);
  assert.equal(stdout.trim(), '');
});

test('hook stays silent when claim is backed by a curl tool call in the same turn', () => {
  const transcript = writeTranscript({
    content: [
      { type: 'text', text: 'Verified — the federal page is live.' },
      { type: 'tool_use', name: 'Bash', input: { command: 'curl -s https://thumbgate-production.up.railway.app/federal | head' } },
    ],
  });
  const { stdout } = runHook(transcript, { env: { THUMBGATE_DEPLOY_PROOF_GATE: '0' } });
  assert.equal(stdout.trim(), '');
});

test('deploy-proof gate: a health read after the push settles the claim; a read before it does not', () => {
  const before = writeTranscript({
    content: [
      { type: 'tool_use', name: 'Bash', input: { command: 'curl -s https://thumbgate-production.up.railway.app/federal | head' } },
      { type: 'tool_use', name: 'Bash', input: { command: 'git push origin main' } },
      { type: 'text', text: 'Verified — the federal page is live.' },
    ],
  });
  assert.equal(JSON.parse(runHook(before, { env: { THUMBGATE_DEPLOY_PROOF_GATE: '' } }).stdout.trim()).gate, 'deploy-proof');
  const after = writeTranscript({
    content: [
      { type: 'tool_use', name: 'Bash', input: { command: 'git push origin main' } },
      { type: 'tool_use', name: 'Bash', input: { command: 'curl -s https://thumbgate-production.up.railway.app/health' } },
      { type: 'text', text: 'Verified — the federal page is live.' },
    ],
  });
  assert.equal(runHook(after, { env: { THUMBGATE_DEPLOY_PROOF_GATE: '' } }).stdout.trim(), '');
});

test('findClaim catches the 2026-06-11 added completion phrases', () => {
  assert.ok(findClaim('All tests are green.'));
  assert.ok(findClaim('all green now'));
  assert.ok(findClaim('Tests passing.'));
  assert.ok(findClaim('All checks passed.'));
  assert.ok(findClaim('Verified.'));
  assert.ok(findClaim('Confirmed.'));
  assert.ok(findClaim('The build is stable.'));
  assert.ok(findClaim('All clear.'));
  assert.ok(findClaim('Good to go.'));
  assert.ok(findClaim('The race is over.'));
  assert.ok(findClaim('We are no longer racing.'));
});

test('added phrases still respect the proof-gate (claim + test run = silent)', () => {
  const transcript = writeTranscript({
    content: [
      { type: 'text', text: 'All tests pass.' },
      { type: 'tool_use', name: 'Bash', input: { command: 'npm test' } },
    ],
  });
  const { stdout } = runHook(transcript);
  assert.equal(stdout.trim(), '');
});

test('added phrase fires the reminder when unproven', () => {
  const transcript = writeTranscript({
    content: [{ type: 'text', text: 'All green, the race is over.' }],
  });
  const { stdout } = runHook(transcript);
  assert.match(stdout, /anti-claim gate/i);
});

test('strict mode (THUMBGATE_STRICT_ENFORCEMENT=1) emits a block decision, not a reminder', () => {
  const transcript = writeTranscript({
    content: [{ type: 'text', text: 'Everything is done and verified.' }],
  });
  const res = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ transcript_path: transcript }),
    encoding: 'utf8',
    timeout: 5000,
    env: { ...process.env, THUMBGATE_STRICT_ENFORCEMENT: '1' },
  });
  const out = JSON.parse((res.stdout || '').trim());
  assert.equal(out.decision, 'block');
  assert.match(out.reason, /anti-claim gate \(strict\)/i);
});

test('strict mode stays silent when the claim has proof', () => {
  const transcript = writeTranscript({
    content: [
      { type: 'text', text: 'Verified.' },
      { type: 'tool_use', name: 'Bash', input: { command: 'npm test' } },
    ],
  });
  const res = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ transcript_path: transcript }),
    encoding: 'utf8',
    timeout: 5000,
    env: { ...process.env, THUMBGATE_STRICT_ENFORCEMENT: '1' },
  });
  assert.equal((res.stdout || '').trim(), '');
});

test('hook stays silent when no claim phrase appears', () => {
  const transcript = writeTranscript({
    content: [
      { type: 'text', text: 'Wrote the workflow file. CI will run on next push.' },
    ],
  });
  const { stdout } = runHook(transcript);
  assert.equal(stdout.trim(), '');
});

test('hook hard-blocks a factual mismatch without requiring an MCP tool call', () => {
  const root = makeVerifierRoot();
  const res = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({
      hook_event_name: 'Stop',
      stop_hook_active: false,
      cwd: root,
      last_assistant_message: 'file README.md has 4 lines',
    }),
    encoding: 'utf8',
    timeout: 5000,
  });
  const out = JSON.parse((res.stdout || '').trim());
  assert.equal(out.decision, 'block');
  assert.equal(out.verification.verified, false);
  assert.equal(out.verification.failures[0].status, 'mismatch');
  assert.equal(out.verification.failures[0].actual, 3);
  fs.rmSync(root, { recursive: true, force: true });
});

test('hook allows a factual claim only after the configured source matches', () => {
  const root = makeVerifierRoot();
  const res = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({
      hook_event_name: 'Stop',
      stop_hook_active: false,
      cwd: root,
      last_assistant_message: 'file README.md has 3 lines',
    }),
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.equal((res.stdout || '').trim(), '');
  fs.rmSync(root, { recursive: true, force: true });
});

test('hook hard-blocks an arbitrary configured claim-template mismatch', () => {
  const root = makeVerifierRoot();
  const res = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({
      hook_event_name: 'Stop',
      stop_hook_active: false,
      cwd: root,
      last_assistant_message: 'The nightly batch built 17 invoices.',
    }),
    encoding: 'utf8',
    timeout: 5000,
  });
  const out = JSON.parse((res.stdout || '').trim());
  assert.equal(out.decision, 'block');
  assert.equal(out.verification.failures[0].status, 'mismatch');
  assert.equal(out.verification.failures[0].verifierId, 'nightly-invoices');
  assert.equal(out.verification.failures[0].expected, 17);
  assert.equal(out.verification.failures[0].actual, 12);
  fs.rmSync(root, { recursive: true, force: true });
});

test('published CLI Stop-hook entrypoint hard-blocks a configured claim mismatch', () => {
  const root = makeVerifierRoot();
  const res = spawnSync(process.execPath, [CLI, 'claim-stop-check'], {
    cwd: root,
    input: JSON.stringify({
      hook_event_name: 'Stop',
      stop_hook_active: false,
      cwd: root,
      last_assistant_message: 'The nightly batch built 17 invoices.',
    }),
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.equal(res.status, 0);
  const out = JSON.parse((res.stdout || '').trim());
  assert.equal(out.decision, 'block');
  assert.equal(out.verification.failures[0].verifierId, 'nightly-invoices');
  assert.equal(out.verification.failures[0].actual, 12);
  fs.rmSync(root, { recursive: true, force: true });
});

test('hook fails closed when a parsed factual claim has no configured verifier', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-anticlaim-unconfigured-'));
  const res = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({
      hook_event_name: 'Stop',
      stop_hook_active: false,
      cwd: root,
      last_assistant_message: 'the row count is 1,284',
    }),
    encoding: 'utf8',
    timeout: 5000,
  });
  const out = JSON.parse((res.stdout || '').trim());
  assert.equal(out.decision, 'block');
  assert.equal(out.verification.failures[0].status, 'unconfigured');
  fs.rmSync(root, { recursive: true, force: true });
});

test('hook yields on the host correction retry marker', () => {
  const res = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({
      hook_event_name: 'Stop',
      stop_hook_active: true,
      last_assistant_message: 'the row count is 1,284',
    }),
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.equal((res.stdout || '').trim(), '');
});

test('hook is safe with missing transcript_path', () => {
  const res = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({}),
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.equal(res.status, 0);
  assert.equal((res.stdout || '').trim(), '');
});

test('extractText concatenates text blocks; extractToolUseSummary captures tool inputs', () => {
  const message = {
    content: [
      { type: 'text', text: 'Done.' },
      { type: 'tool_use', name: 'Bash', input: { command: 'echo ok' } },
      { type: 'tool_use', name: 'Read', input: { file_path: '/tmp/x' } },
    ],
  };
  assert.equal(extractText(message), 'Done.');
  const summary = extractToolUseSummary(message);
  assert.match(summary, /Bash: echo ok/);
  assert.match(summary, /Read: \/tmp\/x/);
});

test('CLAIM_PATTERNS and PROOF_PATTERNS are exported as arrays of RegExp', () => {
  assert.ok(Array.isArray(CLAIM_PATTERNS) && CLAIM_PATTERNS.every((p) => p instanceof RegExp));
  assert.ok(Array.isArray(PROOF_PATTERNS) && PROOF_PATTERNS.every((p) => p instanceof RegExp));
});

test('soft reminder is parked by the Stop hook and delivered once on the next prompt', () => {
  const reminderDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-claim-reminders-'));
  const feedbackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-claim-reminders-fb-'));
  const env = {
    THUMBGATE_CLAIM_REMINDER_DIR: reminderDir,
    THUMBGATE_DEPLOY_PROOF_GATE: '0',
    THUMBGATE_STRICT_ENFORCEMENT: '',
  };
  const transcript = writeTranscript({
    content: [{ type: 'text', text: 'Everything is done and working.' }],
  });
  const stop = runHook(transcript, { env, payload: { session_id: 'sess-123' } });
  assert.match(stop.stdout, /anti-claim gate/i);
  assert.ok(fs.existsSync(path.join(reminderDir, 'sess-123.json')), 'Stop hook should park the reminder');

  const cli = path.join(__dirname, '..', 'bin', 'cli.js');
  const prompt = (sessionId) => spawnSync(process.execPath, [cli, 'hook-auto-capture'], {
    input: JSON.stringify({ session_id: sessionId, prompt: 'what next?', cwd: feedbackDir }),
    env: { ...process.env, ...env, THUMBGATE_FEEDBACK_DIR: feedbackDir, THUMBGATE_STATE_DIR: feedbackDir, CLAUDE_USER_PROMPT: '' },
    encoding: 'utf8',
    timeout: 20000,
  }).stdout;

  assert.doesNotMatch(prompt('other-session'), /anti-claim gate/i, 'another session must not get it');
  assert.match(prompt('sess-123'), /anti-claim gate/i, 'next prompt in the same session delivers it');
  assert.doesNotMatch(prompt('sess-123'), /anti-claim gate/i, 'delivered only once');
});
