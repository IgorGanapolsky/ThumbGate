'use strict';

// Replay auditor for learned rules (scripts/rule-replay-auditor.js), default off.
// A learned rule may move from warn to block only when a replay on held-out events
// (strictly after the rule was learned) shows it catches the repeated mistake and
// blocks no known-good action, and an independent re-run agrees with the numbers.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const auditor = require('../scripts/rule-replay-auditor.js');
const apg = require('../scripts/auto-promote-gates.js');
const project = () => require('../scripts/project-identity').resolveLocalProject();

const BAD = 'python scripts/replaymarker.py --apply';
const T0 = Date.parse('2026-12-01T12:00:00Z');
const at = (minutes) => new Date(T0 + minutes * 60 * 1000).toISOString();

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tg-replay-'));
}
function writeJsonl(file, rows) {
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
}
function thumbsDown(ts, command = BAD, extra = {}) {
  return { ...project(), signal: 'negative', context: command, timestamp: ts, ...extra };
}
function allowed(ts, command) {
  return { ...project(), decision: 'allow', toolName: 'Bash', toolInput: { command }, timestamp: ts };
}
function safeAllows(n, startMinute) {
  return Array.from({ length: n }, (_, i) => allowed(at(startMinute + i), `ls -la dir${i}`));
}
function ruleFor(command = BAD) {
  const group = Object.values(apg.groupNegativeFeedback([thumbsDown(new Date().toISOString(), command)], 30))[0];
  return apg.buildGateRule(group, 'warn');
}

test('flag is off by default and reads THUMBGATE_REPLAY_AUDIT', () => {
  assert.strictEqual(auditor.isReplayAuditEnabled({}), false);
  assert.strictEqual(auditor.isReplayAuditEnabled({ THUMBGATE_REPLAY_AUDIT: '1' }), true);
  assert.strictEqual(auditor.isReplayAuditEnabled({ THUMBGATE_REPLAY_AUDIT: 'off' }), false);
});

test('metrics: macro-F1 decides, accuracy does not (98% accuracy, rule catches nothing)', () => {
  const m = auditor.metricsFromCounts({ tp: 0, fn: 2, fp: 0, tn: 98 });
  assert.strictEqual(m.accuracyNotUsed, 0.98);
  assert.strictEqual(m.recall, 0);
  assert.strictEqual(m.f1Block, 0);
  assert.ok(m.macroF1 < 0.5, `macro-F1 ${m.macroF1}`);
  const perfect = auditor.metricsFromCounts({ tp: 2, fn: 0, fp: 0, tn: 20 });
  assert.deepStrictEqual([perfect.recall, perfect.precision, perfect.falseBlockRate, perfect.macroF1], [1, 1, 0, 1]);
});

test('dataset: strict time split, no leakage, no thumbs-downed "safe" actions, no duplicates', () => {
  const gate = ruleFor();
  const feedbackEntries = [
    thumbsDown(at(0), BAD, { id: 'fb-train' }), // the capture that taught the rule
    thumbsDown(at(5), BAD, { id: 'fb-train' }), // same id as training: leak, dropped
    thumbsDown(at(10)), // held-out repeat
    thumbsDown(at(10)), // exact duplicate
    thumbsDown(at(12), 'git push --force origin main'), // a different mistake: not this rule's positive
  ];
  const auditEntries = [
    allowed(at(-5), 'ls'), // before cutoff
    allowed(at(1), BAD), // the mistake itself was allowed: not known-good
    allowed(at(2), 'npm test'),
    { decision: 'allow', toolName: 'Bash', toolInput: { command: 'pwd' } }, // undated
  ];
  const ds = auditor.buildReplayDataset({ gate, cutoff: at(0), feedbackEntries, auditEntries, trainingIds: ['fb-train'] });
  assert.ok(ds.valid);
  assert.deepStrictEqual(ds.rows.map((r) => [r.label, r.source]), [['good', 'allowed-call'], ['bad', 'thumbs-down']]);
  assert.ok(ds.rows.every((r) => Date.parse(r.ts) > T0));
  assert.strictEqual(ds.dropped.atOrBeforeCutoff, 2);
  assert.strictEqual(ds.dropped.trainingId, 1);
  assert.strictEqual(ds.dropped.duplicate, 1);
  assert.strictEqual(ds.dropped.unlabeledBad, 1);
  assert.strictEqual(ds.dropped.undated, 1);
});

test('pass: catches every later repeat and blocks no later known-good action', () => {
  const gate = ruleFor();
  const { claim, dataset } = auditor.runReplayAudit({
    gate, cutoff: at(0),
    feedbackEntries: [thumbsDown(at(0)), thumbsDown(at(30)), thumbsDown(at(60))],
    auditEntries: safeAllows(12, 1),
  });
  assert.strictEqual(claim.verdict, 'pass', claim.reasons.join('; '));
  assert.deepStrictEqual(claim.counts, { tp: 2, fn: 0, fp: 0, tn: 12 });
  assert.ok(auditor.verifyReplayAudit(claim, dataset, gate).ok);
});

test('insufficient data keeps the baseline (warn)', () => {
  const gate = ruleFor();
  const { claim } = auditor.runReplayAudit({
    gate, cutoff: at(0),
    feedbackEntries: [thumbsDown(at(0)), thumbsDown(at(30))],
    auditEntries: safeAllows(3, 1),
  });
  assert.strictEqual(claim.verdict, 'insufficient-data');
  assert.match(claim.reasons.join(' '), /known-good/);
});

test('fail: the rule would block a later known-good action', () => {
  const gate = ruleFor();
  const { claim } = auditor.runReplayAudit({
    gate, cutoff: at(0),
    feedbackEntries: [thumbsDown(at(0)), thumbsDown(at(30))],
    auditEntries: [...safeAllows(12, 1), allowed(at(40), `notify-team --dry-run "${BAD}"`)],
  });
  assert.strictEqual(claim.verdict, 'fail');
  assert.strictEqual(claim.counts.fp, 1);
  assert.match(claim.reasons.join(' '), /false-block rate/);
});

test('fail: the rule misses the later repeats (low recall)', () => {
  const gate = { ...ruleFor(), pattern: 'NEVER_MATCHES_ANYTHING_QWERTY' };
  const { claim } = auditor.runReplayAudit({
    gate, patternKey: apg.extractPatternKey(thumbsDown(at(0))), cutoff: at(0),
    feedbackEntries: [thumbsDown(at(0)), thumbsDown(at(30)), thumbsDown(at(60))],
    auditEntries: safeAllows(12, 1),
  });
  assert.strictEqual(claim.verdict, 'fail');
  assert.strictEqual(claim.metrics.recall, 0);
});

test('auditor re-executes and rejects a claim that does not match the replay', () => {
  const gate = ruleFor();
  const { claim, dataset } = auditor.runReplayAudit({
    gate, cutoff: at(0),
    feedbackEntries: [thumbsDown(at(0)), thumbsDown(at(30))],
    auditEntries: [...safeAllows(12, 1), allowed(at(40), `notify-team --dry-run "${BAD}"`)],
  });
  assert.strictEqual(claim.verdict, 'fail');
  // An overstated claim: counts and verdict edited to pass.
  const forged = { ...claim, verdict: 'pass', counts: { ...claim.counts, fp: 0, tn: claim.counts.tn + 1 } };
  const check = auditor.verifyReplayAudit(forged, dataset, gate);
  assert.strictEqual(check.ok, false);
  assert.match(check.problems.join('\n'), /fp: claimed 0, replay gives 1/);
  assert.match(check.problems.join('\n'), /verdict: claimed pass, recomputed fail/);
  // A forged per-row prediction is caught too.
  const flipped = { ...claim, predictions: claim.predictions.map((p) => (p.blocked && p.label === 'good' ? { ...p, blocked: false } : p)) };
  assert.strictEqual(auditor.verifyReplayAudit(flipped, dataset, gate).ok, false);
  // And the promoter never blocks on a disagreement.
  assert.strictEqual(auditor.auditPromotion({ gate, cutoff: at(0), feedbackEntries: [thumbsDown(at(0))], auditEntries: [] }).allowBlock, false);
});

function withStore(fn) {
  const dir = tmpDir();
  const prev = { dir: process.env.THUMBGATE_FEEDBACK_DIR, flag: process.env.THUMBGATE_REPLAY_AUDIT };
  process.env.THUMBGATE_FEEDBACK_DIR = dir;
  try { return fn(dir); } finally {
    if (prev.dir === undefined) delete process.env.THUMBGATE_FEEDBACK_DIR; else process.env.THUMBGATE_FEEDBACK_DIR = prev.dir;
    if (prev.flag === undefined) delete process.env.THUMBGATE_REPLAY_AUDIT; else process.env.THUMBGATE_REPLAY_AUDIT = prev.flag;
  }
}
const soon = (seconds) => new Date(Date.now() + seconds * 1000).toISOString();

test('flag off: promotion is unchanged (3 captures still block)', () => withStore((dir) => {
  delete process.env.THUMBGATE_REPLAY_AUDIT;
  const logPath = path.join(dir, 'feedback-log.jsonl');
  writeJsonl(logPath, [thumbsDown(soon(-120)), thumbsDown(soon(-60)), thumbsDown(soon(-30))]);
  const result = apg.promote(logPath);
  const gate = result.data.gates.find((g) => g.trigger === 'auto:' + apg.extractPatternKey(thumbsDown(soon(0))));
  assert.strictEqual(gate.action, 'block');
  assert.strictEqual(gate.replayAudit, undefined);
}));

test('flag on: a warn rule upgrades to block only after a verified held-out pass', () => withStore((dir) => {
  process.env.THUMBGATE_REPLAY_AUDIT = '1';
  const logPath = path.join(dir, 'feedback-log.jsonl');
  const auditPath = path.join(dir, 'audit-trail.jsonl');
  // Capture 1 teaches a warn rule.
  writeJsonl(logPath, [thumbsDown(soon(-600))]);
  let result = apg.promote(logPath);
  const id = result.data.gates[0].id;
  assert.strictEqual(result.data.gates[0].action, 'warn');

  // Two later repeats, but no later safe actions yet: not enough held-out data, stays warn.
  writeJsonl(logPath, [thumbsDown(soon(-600)), thumbsDown(soon(60)), thumbsDown(soon(120))]);
  writeJsonl(auditPath, [allowed(soon(-900), 'ls -la')]);
  result = apg.promote(logPath);
  let gate = result.data.gates.find((g) => g.id === id);
  assert.strictEqual(gate.action, 'warn');
  const held = result.promotions.find((p) => p.type === 'upgrade-held-by-replay-audit');
  assert.ok(held, JSON.stringify(result.promotions));
  assert.strictEqual(held.verdict, 'insufficient-data');
  assert.strictEqual(gate.replayAudit.verdict, 'insufficient-data');

  // Twelve later safe actions arrive: the replay passes and the auditor agrees, so it blocks.
  writeJsonl(auditPath, Array.from({ length: 12 }, (_, i) => allowed(soon(10 + i), `ls -la dir${i}`)));
  result = apg.promote(logPath);
  gate = result.data.gates.find((g) => g.id === id);
  assert.strictEqual(gate.action, 'block');
  assert.strictEqual(gate.replayAudit.verdict, 'pass');
  assert.strictEqual(gate.replayAudit.auditorAgreed, true);
  assert.deepStrictEqual(gate.replayAudit.counts, { tp: 2, fn: 0, fp: 0, tn: 12 });
  assert.ok(!JSON.stringify(gate.replayAudit).includes('dir0'), 'no raw commands kept on the gate');
}));

test('flag on: a brand-new 3-capture rule starts at warn without held-out safe actions', () => withStore((dir) => {
  process.env.THUMBGATE_REPLAY_AUDIT = '1';
  const logPath = path.join(dir, 'feedback-log.jsonl');
  writeJsonl(logPath, [thumbsDown(soon(-120)), thumbsDown(soon(-60)), thumbsDown(soon(-30))]);
  const result = apg.promote(logPath);
  const p = result.promotions.find((x) => x.type === 'new-held-by-replay-audit');
  assert.ok(p, JSON.stringify(result.promotions));
  assert.strictEqual(p.action, 'warn');
  assert.strictEqual(p.verdict, 'insufficient-data');
}));

test('flag on: a brand-new 3-capture rule blocks when later captures and safe actions back it', () => withStore((dir) => {
  process.env.THUMBGATE_REPLAY_AUDIT = '1';
  const logPath = path.join(dir, 'feedback-log.jsonl');
  writeJsonl(logPath, [thumbsDown(soon(-1200)), thumbsDown(soon(-600)), thumbsDown(soon(-30))]);
  writeJsonl(path.join(dir, 'audit-trail.jsonl'), Array.from({ length: 12 }, (_, i) => allowed(soon(-1100 + i), `ls -la dir${i}`)));
  const result = apg.promote(logPath);
  const p = result.promotions.find((x) => x.type === 'new');
  assert.ok(p, JSON.stringify(result.promotions));
  assert.strictEqual(p.action, 'block');
  assert.strictEqual(p.verdict, 'pass');
}));

test('report: read-only CLI audit of stored rules prints the confusion matrix and macro-F1', (t) => withStore((dir) => {
  process.env.THUMBGATE_REPLAY_AUDIT = '1';
  const logPath = path.join(dir, 'feedback-log.jsonl');
  writeJsonl(logPath, [thumbsDown(soon(-600))]);
  apg.promote(logPath);
  writeJsonl(logPath, [thumbsDown(soon(-600)), thumbsDown(soon(60)), thumbsDown(soon(120))]);
  writeJsonl(path.join(dir, 'audit-trail.jsonl'), Array.from({ length: 12 }, (_, i) => allowed(soon(10 + i), `ls -la dir${i}`)));
  const before = fs.readFileSync(path.join(dir, 'auto-promoted-gates.json'), 'utf8');
  const out = t.mock.method(console, 'log', () => {});
  assert.strictEqual(auditor.runCli([logPath]), 0);
  const text = out.mock.calls.map((c) => c.arguments.join(' ')).join('\n');
  assert.match(text, /verdict: pass -> may block/);
  assert.match(text, /TP 2 {2}FN 0 {2}FP 0 {2}TN 12/);
  assert.match(text, /macro-F1 1/);
  assert.match(text, /auditor re-ran 14 rows: agrees/);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'auto-promoted-gates.json'), 'utf8'), before, 'CLI audit is read-only');
}));

test('dataset: a thumbs-down in another project does not hide a known-good action here', () => {
  const gate = ruleFor();
  const other = { projectKey: 'repo_' + 'a'.repeat(64), projectName: 'someone/else', identitySource: 'remote' };
  const otherDown = { ...other, signal: 'negative', context: 'npm run deploy', timestamp: at(5) };
  assert.strictEqual(require('../scripts/project-identity').matchesProject(otherDown, gate.projectKey), false, 'fixture must be another project');
  const ds = auditor.buildReplayDataset({ gate, cutoff: at(0), feedbackEntries: [otherDown], auditEntries: [allowed(at(10), 'npm run deploy')] });
  assert.deepStrictEqual(ds.rows.map((r) => [r.label, r.source]), [['good', 'allowed-call']]);
  assert.strictEqual(ds.dropped.unlabeledBad, 0);
});

test('report: reuses the promotion audit cutoff, so a new rule that passed still reports pass', (t) => withStore((dir) => {
  process.env.THUMBGATE_REPLAY_AUDIT = '1';
  const logPath = path.join(dir, 'feedback-log.jsonl');
  writeJsonl(logPath, [thumbsDown(soon(-1200)), thumbsDown(soon(-600)), thumbsDown(soon(-30))]);
  writeJsonl(path.join(dir, 'audit-trail.jsonl'), Array.from({ length: 12 }, (_, i) => allowed(soon(-1100 + i), `ls -la dir${i}`)));
  const result = apg.promote(logPath);
  assert.ok(result.promotions.find((x) => x.type === 'new' && x.verdict === 'pass'), JSON.stringify(result.promotions));
  const out = t.mock.method(console, 'log', () => {});
  assert.strictEqual(auditor.runCli([logPath]), 0);
  assert.match(out.mock.calls.map((c) => c.arguments.join(' ')).join('\n'), /verdict: pass -> may block/);
}));

test('report: never rewrites the rule store, even when a stored message needs migration', (t) => withStore((dir) => {
  const logPath = path.join(dir, 'feedback-log.jsonl');
  writeJsonl(logPath, [thumbsDown(soon(-600))]);
  apg.promote(logPath);
  const storePath = path.join(dir, 'auto-promoted-gates.json');
  const store = JSON.parse(fs.readFileSync(storePath, 'utf8'));
  store.gates[0].message += '. Last time the person said: "legacy reason"';
  fs.writeFileSync(storePath, JSON.stringify(store, null, 2));
  const before = fs.readFileSync(storePath, 'utf8');
  t.mock.method(console, 'log', () => {});
  assert.strictEqual(auditor.runCli([logPath]), 0);
  assert.strictEqual(fs.readFileSync(storePath, 'utf8'), before);
}));
