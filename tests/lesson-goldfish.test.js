'use strict';

// Goldfish check (scripts/lesson-goldfish.js): can a fresh session with no chat history use each lesson?
// Cases come from real lesson shapes seen in a production memory-log (rewritten, no real content).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { checkLesson, auditLessons, lessonText, format } = require('../scripts/lesson-goldfish');

const reasons = (lesson) => checkLesson(lesson).problems.map((p) => `${p.check}: ${p.reason}`);

test('a well-written thumbs-down passes and counts as concrete', () => {
  const lesson = {
    id: 'good',
    title: 'MISTAKE: Deploy check read the old Railway host instead of the live domain',
    content: 'What went wrong: Deploy check read the old Railway host instead of the live domain.\nHow to avoid: Verify on https://example.com/health first.',
    whatWentWrong: 'Deploy check read the old Railway host instead of the live domain.',
    whatToChange: 'Verify deploys on https://example.com/health (buildSha) before saying live.',
    category: 'error',
  };
  assert.deepEqual(reasons(lesson), []);
  assert.equal(checkLesson(lesson).concrete, true);
  assert.equal(checkLesson(lesson).signal, 'down');
});

test('comprehension: too thin, points at the chat, or no known cause', () => {
  assert.match(reasons({ title: 'SUCCESS: Good schedule', content: 'What worked: Good schedule', category: 'learning' })[0], /too thin.*2 words/);
  assert.ok(reasons({ signal: 'negative', content: 'thumbs down was for the vertical lines in your message. never do that again.' })
    .some((r) => /points at the chat/.test(r)));
  assert.ok(reasons({ signal: 'negative', content: 'Overclaims in the previous reply about pages read.', whatToChange: 'Say which agent read each page before claiming it.' })
    .some((r) => /"the previous reply"/.test(r)));
  assert.ok(reasons({ signal: 'negative', whatWentWrong: 'Igor did not say what was wrong with the long report.', whatToChange: 'Ask one short question about what was wrong.' })
    .some((r) => /nobody said what was wrong/.test(r)));
});

test('"again" or "before" alone does not count as pointing at the chat', () => {
  assert.deepEqual(reasons({
    signal: 'negative',
    whatWentWrong: 'A third follow-up email to the same vendor was about to go out.',
    whatToChange: 'Do not email that vendor again unless the owner names them; check the sent log before any send.',
  }), []);
});

test('readiness: a mistake with no fix, or a fix that repeats the mistake', () => {
  assert.ok(reasons({ category: 'error', title: 'MISTAKE: Scheduled the visit an hour after the technician shift ends', content: 'What went wrong: Scheduled the visit an hour after the technician shift ends' })
    .some((r) => /readiness: says what went wrong but not what to do/.test(r)));
  const copy = 'Asked the owner three times to click the same sign-in button while rechecking a stale page.';
  assert.ok(reasons({ category: 'error', whatWentWrong: copy, whatToChange: copy })
    .some((r) => /readiness: the "what to change" just repeats the mistake/.test(r)));
  // Same thing written only inside content, as older captures did (the fix is a truncated copy of the mistake).
  assert.ok(reasons({ category: 'error', content: `What went wrong: ${copy}\nHow to avoid: ${copy.slice(0, 60)}` })
    .some((r) => /repeats the mistake/.test(r)));
  // A fix that opens with the mistake and then adds what to do is a real fix (CodeRabbit, #5591).
  assert.deepEqual(reasons({
    category: 'error',
    whatWentWrong: 'Pushed to main with failing tests.',
    whatToChange: 'Pushed to main with failing tests. Run npm test before git push.',
  }), []);
  // A copied fix still teaches when the mistake was itself written as a rule (fresh-model Goldfish sample, 2026-12-02).
  const rule = 'Never unlink the billing account or swap API keys unless the owner asks for it by name.';
  assert.deepEqual(reasons({ category: 'error', whatWentWrong: rule, whatToChange: rule }), []);
  // Thumbs-ups have no readiness check: what worked is the lesson.
  assert.deepEqual(reasons({ signal: 'positive', whatWorked: 'Rebased onto the commit before the leak and proved the tree was unchanged.' }), []);
});

test('lessonText strips labels and does not double-count a title the body repeats', () => {
  const text = lessonText({ title: 'MISTAKE: Pushed without tests', content: 'What went wrong: Pushed without tests\nHow to avoid: Run npm test first.' });
  assert.equal(text.includes('MISTAKE'), false);
  assert.equal(text.includes('What went wrong'), false);
  assert.equal(text.split('Pushed without tests').length - 1, 1);
});

test('audit counts and the report skip demoted and pruned lessons', () => {
  const report = auditLessons([
    { id: 'ok', signal: 'negative', whatWentWrong: 'Ran the migration on the shared database without a dry run.', whatToChange: 'Run `npm run migrate -- --dry-run` first.' },
    { id: 'thin', signal: 'positive', content: 'great job' },
    { id: 'old', signal: 'positive', content: 'great job', demoted: true },
    { id: 'gone', signal: 'positive', content: 'nice', pruned: true },
  ]);
  assert.equal(report.checked, 2);
  assert.equal(report.pass, 1);
  assert.equal(report.comprehension, 1);
  assert.equal(report.concrete, 1);
  assert.deepEqual(report.flagged.map((f) => f.id), ['thin']);
  const text = format(report);
  assert.match(text, /Goldfish check: 2 lessons/);
  assert.match(text, /Report only: nothing was changed/);
});

test('thumbgate lesson-goldfish reads this project\'s lessons and never edits them', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-goldfish-'));
  const feedbackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-goldfish-fb-'));
  const projectKey = require('../scripts/project-identity').resolveLocalProject(cwd).projectKey;
  const file = path.join(feedbackDir, 'memory-log.jsonl');
  const rows = [
    { id: 'm1', signal: 'negative', whatWentWrong: 'Pushed to main with failing tests.', whatToChange: 'Run npm test before git push.', projectKey },
    { id: 'm2', signal: 'negative', content: 'thumbs down was for your last message', projectKey },
    { id: 'other', signal: 'negative', content: 'thumbs down was for your last message', projectKey: 'some-other-project' },
  ];
  const before = `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`;
  fs.writeFileSync(file, before);
  const env = { ...process.env, HOME: cwd, THUMBGATE_FEEDBACK_DIR: feedbackDir, THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_TELEMETRY: '0' };
  const cli = path.join(__dirname, '..', 'bin', 'cli.js');
  const res = spawnSync(process.execPath, [cli, 'lesson-goldfish', '--json'], { cwd, env, encoding: 'utf8', timeout: 60000 });
  assert.equal(res.status, 0, res.stderr);
  const report = JSON.parse(res.stdout.slice(res.stdout.indexOf('{')));
  assert.equal(report.checked, 2);
  assert.deepEqual(report.flagged.map((f) => f.id), ['m2']);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  const plain = spawnSync(process.execPath, [cli, 'goldfish'], { cwd, env, encoding: 'utf8', timeout: 60000 });
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /points at the chat/);
});

test('--all-projects reads every lesson; an empty project says so instead of "0 lessons, 100% pass"', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-goldfish-all-'));
  const feedbackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-goldfish-all-fb-'));
  fs.writeFileSync(path.join(feedbackDir, 'memory-log.jsonl'), `${JSON.stringify({ id: 'o1', signal: 'negative', content: 'thumbs down was for your last message', projectKey: 'some-other-project' })}\n`);
  const env = { ...process.env, HOME: cwd, THUMBGATE_FEEDBACK_DIR: feedbackDir, THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_TELEMETRY: '0' };
  for (const n of ['PWD', 'INIT_CWD', 'CLAUDE_PROJECT_DIR', 'THUMBGATE_PROJECT_DIR']) delete env[n];
  const cli = path.join(__dirname, '..', 'bin', 'cli.js');
  const here = spawnSync(process.execPath, [cli, 'lesson-goldfish'], { cwd, env, encoding: 'utf8', timeout: 60000 });
  assert.equal(here.status, 0, here.stderr);
  assert.match(here.stdout, /no lessons saved for this project.*--all-projects/s);
  const every = spawnSync(process.execPath, [cli, 'lesson-goldfish', '--all-projects', '--json'], { cwd, env, encoding: 'utf8', timeout: 60000 });
  assert.equal(every.status, 0, every.stderr);
  const report = JSON.parse(every.stdout.slice(every.stdout.indexOf('{')));
  assert.equal(report.checked, 1);
  assert.deepEqual(report.flagged.map((f) => f.id), ['o1']);
});

test('--all-projects also reads other registered stores, but never an excluded one (Codex, #5616)', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-goldfish-reg-'));
  const write = (dir, row) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'memory-log.jsonl'), `${JSON.stringify(row)}\n`); };
  const here = path.join(home, 'here', '.thumbgate');
  const other = path.join(home, 'other', '.thumbgate');
  const secret = path.join(home, 'work', 'client', '.thumbgate');
  write(here, { id: 'h1', signal: 'negative', whatWentWrong: 'Pushed to main with failing tests.', whatToChange: 'Run npm test before git push.' });
  write(other, { id: 'x1', signal: 'negative', content: 'thumbs down was for your last message' });
  write(secret, { id: 's1', signal: 'negative', content: 'thumbs down was for your last message' });
  fs.mkdirSync(path.join(home, '.thumbgate', 'cache'), { recursive: true });
  fs.writeFileSync(path.join(home, '.thumbgate', 'cache', 'feedback-stores.json'), JSON.stringify({ stores: [{ dir: other, at: 1 }, { dir: secret, at: 1 }, { dir: here, at: 1 }] }));
  const env = { HOME: home, THUMBGATE_FEEDBACK_DIR: here, THUMBGATE_EXCLUDED_STORES: path.join(home, 'work') };
  const { readLessons } = require('../scripts/lesson-goldfish');
  const ids = readLessons({ cwd: path.join(home, 'here'), allProjects: true, env }).map((r) => r.id).sort();
  assert.deepEqual(ids, ['h1', 'x1']);
});
