'use strict';

// Phase 1 of the ThumbGate autonomy plan: the session review writes pending
// proposals only. These tests cover the empty case, a repeated dead end, a
// correction the person made, a proposal that duplicates a rule already in
// force, stable ids across two runs over the same evidence, and the promise
// that nothing is ever applied. The last two cover the journal and rollback,
// which Phase 5 will rely on once a later phase starts applying.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const review = require('../scripts/session-review');

const NOW = Date.parse('2026-12-13T21:00:00.000Z');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-review-'));
}

function deadEndEvents(at1 = '2026-12-10T14:00:00.000Z', at2 = '2026-12-11T09:30:00.000Z') {
  return [
    { id: 'f1', signal: 'negative', failedCommand: 'npm publish --dry-run', context: 'published nothing', timestamp: at1 },
    { id: 'f2', signal: 'negative', failedCommand: 'npm publish --dry-run', context: 'published nothing again', timestamp: at2 },
  ];
}

function correctionTranscript() {
  return {
    path: '~/.claude/projects/demo/session-1.jsonl',
    messages: [
      { role: 'user', text: 'update the release notes', at: Date.parse('2026-12-12T10:00:00.000Z') },
      { role: 'assistant', text: 'Edited CHANGELOG.md', at: Date.parse('2026-12-12T10:00:30.000Z') },
      { role: 'user', text: 'no, that is the wrong file, the notes live in RELEASE.md', at: Date.parse('2026-12-12T10:01:00.000Z') },
    ],
    toolEvents: [],
  };
}

function recoveryTranscript() {
  return {
    path: '~/.claude/projects/demo/session-2.jsonl',
    messages: [{ role: 'user', text: 'build it', at: Date.parse('2026-12-12T11:00:00.000Z') }],
    toolEvents: [
      { at: Date.parse('2026-12-12T11:00:05.000Z'), tool: 'Bash', phase: 'call', command: 'npm run build:old' },
      { at: Date.parse('2026-12-12T11:00:06.000Z'), tool: 'Bash', phase: 'result', command: null, isError: true, error: 'unknown script "build:old"' },
      { at: Date.parse('2026-12-12T11:01:00.000Z'), tool: 'Bash', phase: 'call', command: 'npm run build' },
      { at: Date.parse('2026-12-12T11:01:20.000Z'), tool: 'Bash', phase: 'result', command: null, isError: false },
    ],
  };
}

function run(options = {}) {
  return review.runReview({
    feedbackDir: options.feedbackDir,
    now: options.now || NOW,
    inputs: options.inputs,
    skills: [],
    mode: options.mode,
  });
}

test('empty evidence writes an empty pending file and journals nothing', () => {
  const dir = tempDir();
  const result = run({ feedbackDir: dir, inputs: { events: [], audit: [], gates: [], transcripts: [] } });
  assert.deepEqual(result.proposals, []);
  assert.equal(result.wrote, true);
  assert.equal(result.journaled, 0);
  const pending = JSON.parse(fs.readFileSync(result.pendingPath, 'utf8'));
  assert.equal(pending.version, review.PROPOSAL_VERSION);
  assert.equal(pending.phase, 1);
  assert.deepEqual(pending.proposals, []);
  assert.deepEqual(review.readJsonl(result.journalPath), []);
});

test('a repeated dead end becomes one pending proposal with its evidence and timestamps', () => {
  const dir = tempDir();
  const result = run({ feedbackDir: dir, inputs: { events: deadEndEvents(), audit: [], gates: [], transcripts: [] } });
  assert.equal(result.proposals.length, 1);
  const [proposal] = result.proposals;
  assert.equal(proposal.signal, 'repeated-dead-end');
  assert.equal(proposal.kind, 'rule');
  assert.equal(proposal.status, 'pending');
  assert.equal(proposal.occurrences, 2);
  assert.equal(proposal.evidence.length, 2);
  assert.deepEqual(proposal.evidence.map((e) => e.at), ['2026-12-10T14:00:00.000Z', '2026-12-11T09:30:00.000Z']);
  assert.deepEqual(proposal.evidence.map((e) => e.ref), ['f1', 'f2']);
  assert.equal(proposal.change.action, 'warn');
  assert.ok(proposal.confidence > 0.4 && proposal.confidence <= 0.9, `confidence ${proposal.confidence}`);
  assert.match(proposal.acceptanceCheck, /backtest/);
  assert.match(proposal.observed, /npm publish --dry-run/);
});

test('a correction the person made in a session becomes a lesson proposal', () => {
  const dir = tempDir();
  const result = run({ feedbackDir: dir, inputs: { events: [], audit: [], gates: [], transcripts: [correctionTranscript()] } });
  const corrections = result.proposals.filter((p) => p.signal === 'correction');
  assert.equal(corrections.length, 1);
  const [proposal] = corrections;
  assert.equal(proposal.kind, 'lesson');
  assert.match(proposal.change.lesson, /notes live in RELEASE\.md/);
  assert.equal(proposal.evidence[0].source, '~/.claude/projects/demo/session-1.jsonl');
  assert.equal(proposal.evidence[0].at, '2026-12-12T10:01:00.000Z');
  assert.match(proposal.acceptanceCheck, /repeat misses/);
});

test('a non-trivial recovery becomes a lesson proposal', () => {
  const dir = tempDir();
  const result = run({ feedbackDir: dir, inputs: { events: [], audit: [], gates: [], transcripts: [recoveryTranscript()] } });
  const recoveries = result.proposals.filter((p) => p.signal === 'non-trivial-recovery');
  assert.equal(recoveries.length, 1);
  assert.match(recoveries[0].change.lesson, /the call that worked was `npm run build`\./);
  assert.equal(recoveries[0].evidence.length, 2);
});

test('a proposal that duplicates a rule already in force is not written', () => {
  const dir = tempDir();
  const gates = [{ id: 'manual-1', pattern: 'npm\\s+publish', action: 'block', source: 'manual', expiresAt: null }];
  const result = run({ feedbackDir: dir, inputs: { events: deadEndEvents(), audit: [], gates, transcripts: [] } });
  assert.deepEqual(result.proposals, []);
  assert.equal(result.skipped.length, 1);
  assert.match(result.skipped[0].reason, /already a rule: manual-1/);
});

test('a hand-made rule people keep overriding is proposed for loosening, not swallowed by itself', () => {
  const dir = tempDir();
  const gates = [{ id: 'manual-2', pattern: 'rm -rf build', action: 'block', source: 'manual', expiresAt: null }];
  const audit = [
    { at: '2026-12-12T10:00:00.000Z', override: { gateId: 'manual-2', source: 'cli' } },
    { at: '2026-12-12T12:00:00.000Z', override: { gateId: 'manual-2', source: 'break-glass' } },
    { at: '2026-12-12T13:00:00.000Z', override: { gateId: 'manual-2', source: 'mcp-satisfy' } },
  ];
  const result = run({ feedbackDir: dir, inputs: { events: [], audit, gates, transcripts: [] } });
  assert.equal(result.proposals.length, 1);
  assert.equal(result.proposals[0].signal, 'high-override');
  assert.equal(result.proposals[0].occurrences, 2);
  assert.equal(result.proposals[0].change.gateId, 'manual-2');
  assert.equal(result.proposals[0].change.action, 'warn');
});

test('ids are stable across two runs over the same evidence, and the second run writes nothing', () => {
  const dir = tempDir();
  const inputs = { events: deadEndEvents(), audit: [], gates: [], transcripts: [correctionTranscript()] };
  const first = run({ feedbackDir: dir, inputs });
  const afterFirst = fs.readFileSync(first.pendingPath, 'utf8');
  const journalAfterFirst = review.readJsonl(first.journalPath).length;
  assert.ok(first.proposals.length >= 2);
  assert.equal(journalAfterFirst, first.writtenProposals.length);

  const second = run({ feedbackDir: dir, inputs, now: NOW + 60 * 60 * 1000 });
  assert.deepEqual(second.proposals.map((p) => p.id), first.proposals.map((p) => p.id));
  assert.deepEqual(second.writtenProposals, []);
  assert.equal(second.wrote, false);
  assert.equal(second.journaled, 0);
  assert.equal(fs.readFileSync(second.pendingPath, 'utf8'), afterFirst);
  assert.equal(review.readJsonl(second.journalPath).length, journalAfterFirst);

  // The same evidence in a different directory yields the same ids: they come from content, not order.
  const elsewhere = run({ feedbackDir: tempDir(), inputs });
  assert.deepEqual(elsewhere.proposals.map((p) => p.id), first.proposals.map((p) => p.id));
});

test('no proposal is ever applied: gates and skills are untouched, and --apply is refused', () => {
  const dir = tempDir();
  const gatesFile = path.join(dir, 'auto-promoted-gates.json');
  const gatesBody = `${JSON.stringify({ version: 1, gates: [], promotionLog: [] }, null, 2)}\n`;
  fs.writeFileSync(gatesFile, gatesBody);

  const result = run({ feedbackDir: dir, inputs: { events: deadEndEvents(), audit: [], gates: [], transcripts: [correctionTranscript()] } });
  assert.ok(result.proposals.length > 0);
  assert.ok(result.proposals.every((p) => p.status === 'pending'));
  assert.equal(fs.readFileSync(gatesFile, 'utf8'), gatesBody);
  assert.equal(fs.existsSync(path.join(dir, 'skills')), false);
  assert.equal(fs.existsSync(path.join(dir, 'lesson-checks.json')), false);

  const refused = run({ feedbackDir: dir, mode: 'apply', inputs: { events: deadEndEvents(), audit: [], gates: [], transcripts: [] } });
  assert.equal(refused.refusedApply, true);
  assert.equal(refused.mode, 'propose');
  assert.equal(fs.readFileSync(gatesFile, 'utf8'), gatesBody);
  assert.equal(fs.existsSync(path.join(dir, 'skills')), false);
});

test('every written proposal is journaled, and rollback says a pending proposal has nothing to undo', () => {
  const dir = tempDir();
  const result = run({ feedbackDir: dir, inputs: { events: deadEndEvents(), audit: [], gates: [], transcripts: [] } });
  const journal = review.readJsonl(result.journalPath);
  assert.equal(journal.length, result.writtenProposals.length);
  assert.equal(journal[0].event, 'proposed');
  assert.equal(journal[0].id, result.writtenProposals[0]);
  assert.match(journal[0].proposalHash, /^[0-9a-f]{64}$/);
  assert.equal(journal[0].file, review.PROPOSAL_FILE);

  const undo = review.rollback({ feedbackDir: dir, id: journal[0].id, now: NOW });
  assert.equal(undo.rolledBack, false);
  assert.match(undo.reason, /nothing applied/);

  const unknown = review.rollback({ feedbackDir: dir, id: 'rp_doesnotexist', now: NOW });
  assert.equal(unknown.rolledBack, false);
  assert.match(unknown.reason, /no journal entry/);
});

test('rollback restores a journaled applied change from its backup and journals the restore', () => {
  const dir = tempDir();
  const target = 'lesson-checks.json';
  const backup = path.join('review-backups', 'lesson-checks.json.bak');
  fs.mkdirSync(path.join(dir, 'review-backups'), { recursive: true });
  const before = `${JSON.stringify({ version: 1, checks: [] }, null, 2)}\n`;
  const after = `${JSON.stringify({ version: 1, checks: [{ id: 'lesson-1', status: 'enabled' }] }, null, 2)}\n`;
  fs.writeFileSync(path.join(dir, backup), before);
  fs.writeFileSync(path.join(dir, target), after);
  const beforeSha256 = crypto.createHash('sha256').update(before).digest('hex');
  review.runReview({ feedbackDir: dir, now: NOW, inputs: { events: [], audit: [], gates: [], transcripts: [] } });
  fs.appendFileSync(
    path.join(dir, review.JOURNAL_FILE),
    `${JSON.stringify({ at: '2026-12-13T20:00:00.000Z', event: 'applied', id: 'rp_applied01', file: target, change: { file: target, backupFile: backup, beforeSha256 } })}\n`,
  );

  const result = review.rollback({ feedbackDir: dir, id: 'rp_applied01', now: NOW });
  assert.equal(result.rolledBack, true);
  assert.equal(fs.readFileSync(path.join(dir, target), 'utf8'), before);
  const journal = review.readJsonl(path.join(dir, review.JOURNAL_FILE));
  assert.equal(journal[journal.length - 1].event, 'rolled-back');
  assert.equal(journal[journal.length - 1].id, 'rp_applied01');
});

test('a tampered backup is refused rather than written over the file', () => {
  const dir = tempDir();
  fs.mkdirSync(path.join(dir, 'review-backups'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'review-backups', 'x.bak'), 'tampered\n');
  fs.writeFileSync(path.join(dir, 'gates.json'), 'original\n');
  fs.appendFileSync(
    path.join(dir, review.JOURNAL_FILE),
    `${JSON.stringify({ at: '2026-12-13T20:00:00.000Z', event: 'applied', id: 'rp_applied02', change: { file: 'gates.json', backupFile: 'review-backups/x.bak', beforeSha256: 'deadbeef' } })}\n`,
  );
  const result = review.rollback({ feedbackDir: dir, id: 'rp_applied02', now: NOW });
  assert.equal(result.rolledBack, false);
  assert.match(result.reason, /does not match/);
  assert.equal(fs.readFileSync(path.join(dir, 'gates.json'), 'utf8'), 'original\n');
});

test('a real transcript file is parsed and read end to end', () => {
  const dir = tempDir();
  const transcripts = tempDir();
  const session = path.join(transcripts, 'projects', 'demo', 'session-3.jsonl');
  fs.mkdirSync(path.dirname(session), { recursive: true });
  const lines = [
    { type: 'user', timestamp: '2026-12-12T11:00:00.000Z', message: { role: 'user', content: 'build it' } },
    { type: 'assistant', timestamp: '2026-12-12T11:00:05.000Z', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm run build:old' } }] } },
    { type: 'user', timestamp: '2026-12-12T11:00:06.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'unknown script "build:old"' }] } },
    { type: 'assistant', timestamp: '2026-12-12T11:01:00.000Z', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'npm run build' } }] } },
    { type: 'user', timestamp: '2026-12-12T11:01:20.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', is_error: false, content: 'ok' }] } },
    { type: 'user', timestamp: '2026-12-12T11:02:00.000Z', message: { role: 'user', content: 'no, that is wrong, use the cached build' } },
  ];
  fs.writeFileSync(session, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
  // The review reads file times against its own clock, so pin the fixture to the simulated NOW.
  fs.utimesSync(session, new Date(NOW), new Date(NOW));

  const result = review.runReview({ feedbackDir: dir, transcriptsDir: transcripts, now: NOW, skills: [] });
  assert.equal(result.sources.transcripts, 1);
  const signals = result.proposals.map((p) => p.signal).sort();
  assert.deepEqual(signals, ['correction', 'non-trivial-recovery']);
  assert.match(result.proposals.find((p) => p.signal === 'correction').change.lesson, /cached build/);
});

test('the command line runs one review and refuses --apply', () => {
  const dir = tempDir();
  fs.mkdirSync(dir, { recursive: true });
  // The command line uses the real clock, so its fixture must be recent, and its transcript search must be empty.
  const recent = (hoursAgo) => new Date(Date.now() - hoursAgo * 60 * 60 * 1000).toISOString();
  fs.writeFileSync(path.join(dir, 'feedback-log.jsonl'), `${deadEndEvents(recent(48), recent(24)).map((e) => JSON.stringify(e)).join('\n')}\n`);
  const env = { ...process.env, THUMBGATE_TRANSCRIPTS_DIR: tempDir() };
  const script = path.join(__dirname, '..', 'scripts', 'session-review.js');
  const ok = require('node:child_process').spawnSync(process.execPath, [script, 'review', '--json', `--feedback-dir=${dir}`, '--days=30'], { encoding: 'utf8', env });
  assert.equal(ok.status, 0, ok.stderr);
  const parsed = JSON.parse(ok.stdout);
  assert.equal(parsed.phase, 1);
  assert.equal(parsed.proposals.length, 1);
  assert.equal(parsed.mode, 'propose');

  const refused = require('node:child_process').spawnSync(process.execPath, [script, 'review', '--apply', `--feedback-dir=${dir}`], { encoding: 'utf8', env });
  assert.equal(refused.status, 2);
  assert.match(refused.stdout, /refused/);

  const id = parsed.proposals[0].id;
  const undo = require('node:child_process').spawnSync(process.execPath, [script, 'rollback', id, `--feedback-dir=${dir}`], { encoding: 'utf8', env });
  assert.equal(undo.status, 1);
  assert.match(undo.stdout, /nothing applied/);
});
