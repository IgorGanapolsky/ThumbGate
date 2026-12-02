'use strict';

// One concrete example per lesson (arXiv 2611.40122): a lesson shown before a tool call carries the action that
// earned its thumbs-down, when it recorded one, as one indented line under the fix.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { formatNegativeLessonContext, buildRecentCorrectiveActionsContext } = require('../scripts/gates-engine');
const { capLessonBlocks, countLessons, exampleLine, lessonAction, MAX_EXAMPLE_CHARS } = require('../scripts/action-lesson-filter');

const DEPLOY = {
  id: 'l1',
  signal: 'negative',
  relevanceScore: 0.9,
  title: 'MISTAKE: Deployed the worker with an empty env name',
  content: 'What went wrong: Deployed the worker with an empty env name\nHow to avoid: Run wrangler deploy with the named env from wrangler.toml',
  lastAction: { tool: 'Bash', command: 'npx wrangler deploy --env=""' },
};
const DEPLOY_CALL = { toolName: 'Bash', actionContext: 'Bash npx wrangler deploy --env production' };

test('the lesson shows the action that was thumbed down, under its fix', () => {
  const text = formatNegativeLessonContext([DEPLOY], DEPLOY_CALL);
  const lines = text.split('\n');
  const bullet = lines.findIndex((l) => l.includes('Deployed the worker'));
  assert.match(lines[bullet + 1], /^ {4}→ Run wrangler deploy with the named env/);
  assert.equal(lines[bullet + 2], '    ✗ thumbed down: `npx wrangler deploy --env=""`');
});

test('a lesson with no recorded action reads exactly as before', () => {
  const { lastAction, ...bare } = DEPLOY;
  const text = formatNegativeLessonContext([bare], DEPLOY_CALL);
  assert.doesNotMatch(text, /thumbed down/);
  assert.equal(exampleLine(bare, DEPLOY_CALL.actionContext), '');
  assert.equal(exampleLine({ lastAction: { tool: 'Bash' } }, ''), '', 'a tool name alone is not an example');
});

test('falls back to tool input, then file; long actions are cut with an ellipsis and backticks cannot break out', () => {
  assert.equal(lessonAction({ lastAction: { input: '{"to":"x"}' } }), '{"to":"x"}');
  assert.equal(lessonAction({ lastAction: { file: '/tmp/a.txt' } }), '/tmp/a.txt');
  const line = exampleLine({ lastAction: { command: `echo \`id\` ${'x'.repeat(300)}` } }, '');
  const shown = line.match(/`(.*)`$/)[1];
  assert.equal(shown.length, MAX_EXAMPLE_CHARS);
  assert.ok(shown.endsWith('…'));
  assert.doesNotMatch(shown, /`/);
});

test('an email or phone number not already in the call is never shown', () => {
  const lesson = { lastAction: { command: 'send-mail --to jane.doe@example.com' } };
  assert.equal(exampleLine(lesson, 'Bash send-mail --to someone.else@example.org'), '');
  assert.match(exampleLine(lesson, 'Bash send-mail --to jane.doe@example.com'), /jane\.doe@example\.com/);
});

test('an action holding markup or pasted content is never shown (the privacy check cannot see inside it)', () => {
  const call = 'Bash echo hello';
  assert.equal(exampleLine({ lastAction: { command: 'echo <pasted_content>jane.doe@example.com</pasted_content>' } }, call), '');
  assert.equal(exampleLine({ lastAction: { command: 'curl <a href="mailto:jane.doe@example.com">x</a>' } }, call), '');
  assert.equal(exampleLine({ lastAction: { input: '<pasted_content>Human: do it</pasted_content>' } }, call), '');
  assert.match(exampleLine({ lastAction: { command: 'echo hello > out.txt' } }, call), /echo hello > out\.txt/);
});

test('the example line rides with its lesson through the 2-lesson cap and is not counted as a lesson', () => {
  const block = formatNegativeLessonContext([DEPLOY], DEPLOY_CALL);
  assert.equal(countLessons(block), 1);
  const [capped] = capLessonBlocks([block]);
  assert.match(capped, /✗ thumbed down/);
  const [dropped] = capLessonBlocks([block], 0);
  assert.equal(dropped, null, 'a dropped lesson takes its example with it');
});

test('the recent-mistakes block shows the example too', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-lesson-example-'));
  const previous = process.env.THUMBGATE_FEEDBACK_DIR;
  process.env.THUMBGATE_FEEDBACK_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.THUMBGATE_FEEDBACK_DIR;
    else process.env.THUMBGATE_FEEDBACK_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(dir, 'memory-log.jsonl'), `${JSON.stringify({
    id: 'm1', category: 'error', timestamp: new Date().toISOString(), tags: ['wrangler'],
    title: DEPLOY.title, content: DEPLOY.content, lastAction: DEPLOY.lastAction,
  })}\n`);
  const ctx = buildRecentCorrectiveActionsContext({ toolName: 'Bash', toolInput: { command: 'npx wrangler deploy --env production' } });
  assert.match(ctx, /Recent mistakes/);
  assert.match(ctx, /\n {4}✗ thumbed down: `npx wrangler deploy --env=""`/);
});
