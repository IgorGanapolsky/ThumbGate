'use strict';

// #5623 / #5624 (2 Dec 2026 field report): one session carried 673 lesson blocks, about 254,000 characters, and a
// lesson still sent agents to a folder retired on 27 Nov. scripts/context-budget.js is the one budget every hook
// passes its lesson text through.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const cb = require('../scripts/context-budget');

function home(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-ctx-budget-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, env: { HOME: dir } };
}

const LESSON = 'Never force-push to main; open a PR instead and wait for green CI.';
const pluginBlock = (text) => `<system-reminder>\nThumbGate prior lesson for this tool call:\n1. ${text}\n</system-reminder>`;
const gateBlock = (text, advice) => `[ThumbGate] Past mistakes relevant to this action — read before proceeding:\n  • ${text}\n    → ${advice}`;

test('a lesson shown by one hook is not repeated by another hook in the same session', (t) => {
  const { env } = home(t);
  const first = cb.budgetText(pluginBlock(LESSON), { sessionId: 's1', env });
  assert.match(first.text, /force-push/);
  // Codex review on #5629: advice the session has not seen yet is shown, with its title as context.
  const second = cb.budgetText(`${gateBlock(LESSON, 'push without --force')}\n[GATE:force-push] WARNING: force push`, { sessionId: 's1', env });
  assert.match(second.text, /force-push to main[\s\S]*push without --force[\s\S]*\[GATE:force-push\]/);
  const third = cb.budgetText(`${gateBlock(LESSON, 'push without --force')}\n[GATE:force-push] WARNING: force push`, { sessionId: 's1', env });
  assert.equal(third.text, '[GATE:force-push] WARNING: force push', 'lesson, its advice and its empty header are gone; the warning stays');
  assert.equal(cb.budgetText(pluginBlock(LESSON), { sessionId: 's1', env }).text, '', 'an empty reminder is dropped whole');
  assert.match(cb.budgetText(pluginBlock(LESSON), { sessionId: 'other', env }).text, /force-push/, 'another session sees it');
});

test('refusals pass unchanged, and an off switch turns the budget off', (t) => {
  const { env } = home(t);
  cb.budgetText(pluginBlock(LESSON), { sessionId: 's1', env });
  const deny = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'no', additionalContext: pluginBlock(LESSON) } });
  assert.equal(cb.applyContextBudget(deny, { sessionId: 's1', env }).output, deny);
  const allow = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: pluginBlock(LESSON) } });
  assert.equal(JSON.parse(cb.applyContextBudget(allow, { sessionId: 's1', env }).output).hookSpecificOutput.additionalContext, '');
  assert.equal(cb.applyContextBudget(allow, { sessionId: 's1', env: { ...env, THUMBGATE_CONTEXT_BUDGET: 'off' } }).output, allow);
});

test('per-call and per-session caps, with one notice when the session cap is reached', (t) => {
  const { env } = home(t);
  const lines = Array.from({ length: 40 }, (_, i) => `${i + 1}. Lesson number ${i} about a distinct mistake: ${'x'.repeat(80)}`);
  const one = cb.budgetText(lines.join('\n'), { sessionId: 's1', env });
  assert.ok(one.text.length <= cb.CALL_CAP + 200, `call cap: ${one.text.length}`);
  const small = { ...env, THUMBGATE_CONTEXT_BUDGET: '500' };
  let notices = 0;
  for (let i = 0; i < 10; i += 1) {
    const res = cb.budgetText(`Distinct lesson ${i}: ${'y'.repeat(150)}`, { sessionId: 's2', env: small });
    if (/characters of lessons shown this session/.test(res.text)) notices += 1;
  }
  assert.equal(notices, 1);
});

test('a line pointing into a folder under home that is gone is dropped; a live folder is kept', (t) => {
  const { dir, env } = home(t);
  fs.mkdirSync(path.join(dir, '.thumbgate'));
  const exists = (p) => fs.existsSync(p);
  const text = [
    'Read ~/workspace/thumbgate/README.md before describing ThumbGate.',
    `Check ${dir}/workspace/thumbgate before you answer.`,
    'Write the cache to ~/.thumbgate/new-cache.json, never to the repo.',
    'Run thumbgate --help or npm view thumbgate instead of guessing.',
    'Another machine: /Users/someone-else/workspace/thumbgate is not this one.',
  ].join('\n');
  const res = cb.budgetText(text, { sessionId: 's1', env, home: dir, exists });
  assert.equal(res.staleDropped, 2);
  assert.doesNotMatch(res.text, /workspace\/thumbgate\/README|\/workspace\/thumbgate before/);
  assert.match(res.text, /new-cache\.json/);
  assert.match(res.text, /npm view thumbgate/);
  assert.match(res.text, /someone-else/);
  assert.equal(cb.staleHomePath('see ~/workspace/thumbgate', { home: dir, exists }), path.join(dir, 'workspace', 'thumbgate'));
});

test('after a compaction the session can see its lessons again', (t) => {
  const { env } = home(t);
  cb.budgetText(pluginBlock(LESSON), { sessionId: 's1', env });
  assert.equal(cb.budgetText(pluginBlock(LESSON), { sessionId: 's1', env }).text, '');
  assert.equal(cb.resetSession('s1', { env }), true);
  assert.match(cb.budgetText(pluginBlock(LESSON), { sessionId: 's1', env }).text, /force-push/);
});

// A model of the reported session (not the transcript itself, which stays on Igor's Mac): 673 lesson blocks from a
// pool of 40 lessons, the most relevant ones matching again and again, sent through the three hook formats.
test('replay of a 673-block session: injected characters drop by more than half, every lesson still shown once', (t) => {
  const { env } = home(t);
  let seed = 20261202;
  const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const pool = Array.from({ length: 40 }, (_, i) => ({
    text: `Lesson ${i}: when ${['pushing', 'publishing', 'editing config', 'claiming done', 'deleting files'][i % 5]} in area ${i}, ${'check the evidence first and paste it. '.repeat(1 + (i % 3))}`.trim(),
    advice: `Run the check for area ${i} and show its output.`,
  }));
  const pick = () => pool[Math.min(pool.length - 1, Math.floor(Math.pow(rand(), 2.5) * pool.length))];
  let before = 0;
  let after = 0;
  const offered = new Set();
  const shown = new Set();
  for (let call = 0; call < 673; call += 1) {
    const a = pick();
    const b = pick();
    const kind = call % 3;
    const block = kind === 0 ? pluginBlock(a.text)
      : kind === 1 ? `${gateBlock(a.text, a.advice)}\n  • ${b.text}\n    → ${b.advice}\n[ThumbGate] Recent mistakes (last 24h) — do NOT repeat:\n  • ${b.text}`
        : `ThumbGate lessons that match this request:\n- ${a.text}\n- ${b.text}`;
    before += block.length;
    offered.add(a.text);
    if (kind !== 0) offered.add(b.text);
    const res = cb.budgetText(block, { sessionId: 'replay', env });
    after += res.text.length;
    for (const l of pool) if (res.text.includes(l.text)) shown.add(l.text);
  }
  t.diagnostic(`replay: ${before} characters offered, ${after} shown (${Math.round((1 - after / before) * 100)}% less); ${shown.size} of ${offered.size} distinct lessons shown`);
  assert.ok(before > 150000, `model is the size of the report: ${before}`);
  assert.ok(after <= before / 2, `at least half removed: ${after} of ${before}`);
  assert.equal(shown.size, offered.size, 'every lesson that matched is still shown once');
});

// Codex review on #5629: the real prompt-hook formatter adds "Do instead [scope: ...]" and truncates differently.
test('a lesson printed by the real prompt-hook and plugin-hook formatters is shown once', (t) => {
  const { env } = home(t);
  const { formatPromptReminder } = require('../scripts/prompt-lessons');
  const { formatInjectableReminder } = require('../scripts/lesson-hook-relevance');
  const lesson = { id: 'l1', signal: 'negative', content: `MISTAKE: ${LESSON} ${'Then check the required checks before merging anything. '.repeat(5)}`, whatToChange: 'Open a PR and wait for green CI.', occurrences: 3, tags: ['git'] };
  const first = cb.budgetText(formatPromptReminder([lesson]), { sessionId: 's1', env });
  assert.match(first.text, /Open a PR and wait for green CI/);
  const second = cb.budgetText(formatInjectableReminder([lesson]), { sessionId: 's1', env });
  assert.equal(second.text, '', `shown once across formatters, got: ${second.text}`);
});

// Codex review on #5629: a lesson the budget held back is not logged as shown.
test('prompt-lessons logs only the lessons the budget let through', (t) => {
  const { dir, env } = home(t);
  const fb = path.join(dir, 'fb');
  fs.mkdirSync(fb);
  const projectKey = require('../scripts/project-identity').resolveLocalProject(dir).projectKey;
  const rows = [
    { id: 'a', signal: 'negative', content: 'Never force-push to main when publishing the release branch.', tags: ['git', 'publish'], timestamp: '2026-12-01T00:00:00Z', projectKey },
  ];
  fs.writeFileSync(path.join(fb, 'memory-log.jsonl'), `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
  const saved = { ...process.env };
  Object.assign(process.env, env, { THUMBGATE_FEEDBACK_DIR: fb });
  try {
    const pl = require('../scripts/prompt-lessons');
    const prompt = 'force-push the release branch and publish it';
    const once = pl.run({ prompt, sessionId: 'sx', cwd: dir });
    const twice = pl.run({ prompt, sessionId: 'sx', cwd: dir });
    const logged = fs.existsSync(path.join(fb, 'lesson-injections.jsonl'))
      ? fs.readFileSync(path.join(fb, 'lesson-injections.jsonl'), 'utf8').trim().split('\n').filter(Boolean) : [];
    assert.match(once, /force-push/);
    assert.equal(twice, '', 'the repeat is held back');
    assert.equal(logged.length, 1, 'only the real exposure is logged');
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

test('doctor reports the configured character caps and session usage', (t) => {
  const { dir, env } = home(t);
  const customEnv = { ...env, THUMBGATE_CONTEXT_CALL_BUDGET: '200', THUMBGATE_CONTEXT_BUDGET: '5000', THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_DOCTOR_NO_PRECISION: '1' };
  const big = [
    '1. First distinct lesson with enough detail to fit inside a tight per-call character cap.',
    '2. Second distinct lesson that pushes well past the two-hundred character per-call budget ceiling for this test.',
    '3. Third distinct lesson that must also be dropped by the per-call budget cap.',
  ].join('\n');
  const res = cb.budgetText(big, { sessionId: 'doc-s1', env: customEnv });
  assert.ok(res.chars <= 200, `expected <= 200 chars, got ${res.chars}`);
  assert.ok(res.dropped >= 1);

  const summary = cb.budgetSummary({ env: customEnv });
  assert.equal(summary.enabled, true);
  assert.equal(summary.perCallChars, 200);
  assert.equal(summary.perSessionChars, 5000);
  assert.equal(summary.activeSessions, 1);
  assert.ok(summary.totalChargedChars > 0 && summary.totalOfferedChars >= summary.totalChargedChars);

  const { spawnSync } = require('node:child_process');
  const cli = path.join(__dirname, '..', 'bin', 'cli.js');
  const docJson = spawnSync(process.execPath, [cli, 'doctor', '--json'], { cwd: dir, env: { ...process.env, ...customEnv }, encoding: 'utf8' });
  assert.ok(docJson.status === 0 || docJson.status === 1, docJson.stderr);
  const parsed = JSON.parse(docJson.stdout);
  assert.equal(parsed.contextBudget.perCallChars, 200);
  assert.equal(parsed.contextBudget.perSessionChars, 5000);

  const docText = spawnSync(process.execPath, [cli, 'doctor'], { cwd: dir, env: { ...process.env, ...customEnv }, encoding: 'utf8' });
  assert.ok(docText.status === 0 || docText.status === 1, docText.stderr);
  assert.match(docText.stdout, /Injection budget: per-call 200 chars, per-session 5000 chars.*chars charged\/offered/);
});

test('budgetSummary uses the same string length as the session cap for non-ASCII text', (t) => {
  const { env } = home(t);
  const text = '1. Vérifier le résumé 🔎';
  const customEnv = { ...env, THUMBGATE_CONTEXT_CALL_BUDGET: String(text.length) };
  const shown = cb.budgetText(text, { sessionId: 'doc-accent', env: customEnv });
  assert.equal(shown.chars, text.length);
  assert.ok(Buffer.byteLength(text) > shown.chars);
  const summary = cb.budgetSummary({ env: customEnv });
  assert.equal(summary.perCallChars, text.length);
  assert.equal(summary.totalChargedChars, shown.chars);
  assert.equal(summary.totalOfferedChars, text.length);
  assert.ok(!Object.keys(summary).some(key => key.endsWith('Bytes')));
});

test('doctor totals include only active sessions including the expiry boundary', (t) => {
  const { env } = home(t);
  const now = Date.now();
  const cutoff = now - 2 * 24 * 60 * 60 * 1000;
  const file = cb.statePath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ sessions: {
    old: { at: cutoff - 1, chars: 100 },
    invalid: { at: 'unknown', offered: 100 },
    edge: { at: cutoff, chars: 3, offered: 5, dropped: 1 },
    current: { at: now, chars: 7, offered: 9, dropped: 2 },
  } }));
  const report = cb.budgetSummary({ env, now });
  assert.equal(report.activeSessions, 2);
  assert.equal(report.totalChargedChars, 10);
  assert.equal(report.totalOfferedChars, 14);
  assert.equal(report.totalDroppedLines, 3);
});

test('doctor reports the limits actually applied after rounding', (t) => {
  const { env } = home(t);
  env.THUMBGATE_CONTEXT_CALL_BUDGET = '0.5';
  env.THUMBGATE_CONTEXT_BUDGET = '0.8';
  const summary = cb.budgetSummary({ env });
  assert.equal(summary.perCallChars, cb.CALL_CAP);
  assert.equal(summary.perSessionChars, cb.SESSION_CAP);
  const sample = 'A lesson that fits under both default limits';
  assert.equal(cb.budgetText(sample, { env, sessionId: 'small' }).chars, sample.length);
  env.THUMBGATE_CONTEXT_CALL_BUDGET = '11.9';
  assert.equal(cb.budgetSummary({ env }).perCallChars, 11);
  assert.equal(cb.budgetText(sample, { env, sessionId: 'rounded' }).chars, 0);
});
