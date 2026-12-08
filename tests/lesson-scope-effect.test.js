'use strict';

// Cursor's review, 30 Nov 2026: injected lessons must say what they cover, the same point must not arrive twice
// or pull both ways, and one scorecard (`thumbgate effect`) must show on the status line and the dashboard.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { lessonScope, selectPromptLessons, formatPromptReminder } = require('../scripts/prompt-lessons');
const { readJsonl } = require('../scripts/lesson-effect');

test('each lesson names its scope, narrowest first', () => {
  assert.equal(lessonScope({ lastAction: { tool: 'Bash', command: 'npm publish --tag next' } }), 'this command: npm publish --tag next');
  assert.equal(lessonScope({ lastAction: { tool: 'Edit', file: '/repo/src/billing.js' } }), 'files like billing.js');
  assert.equal(lessonScope({ richContext: { filePaths: ['a/b/railway.json'] } }), 'files like railway.json');
  assert.equal(lessonScope({ tags: ['dotloop'] }), 'dotloop work');
  assert.equal(lessonScope({}), 'general habit');
});

test('the injected text shows the scope and how often the mistake came up', () => {
  const out = formatPromptReminder([{ tags: ['railway'], occurrences: 3, whatToChange: 'Curl health before saying a Railway deploy is live.' }]);
  assert.match(out, /^1\. Do instead \[scope: railway work; came up 3 times\] Curl health/m);
  assert.match(formatPromptReminder([{ tags: ['railway'], content: 'Claimed the deploy was live without a health check.' }]), /^1\. Avoid \[scope: railway work\] Claimed/m);
  assert.doesNotMatch(formatPromptReminder([{ tags: ['railway'], whatToChange: 'Curl health first on railway.' }]), /came up/);
});

test('a thumbs-up lesson reads as keep doing, without its SUCCESS prefix', () => {
  const out = formatPromptReminder([{ signal: 'positive', tags: ['railway'], occurrences: 2, content: 'SUCCESS: Ran the dry-run before the migration.' }]);
  assert.match(out, /^1\. Keep doing \[scope: railway work; worked 2 times\] Ran the dry-run/m);
  assert.match(out, /thumbs-up \(keep doing\) and thumbs-down \(do instead \/ avoid\)/);
});

test('a near-copy and a lesson pulling the other way are dropped; the repeated mistake ranks first', () => {
  const lessons = [
    { id: 'once', signal: 'negative', tags: ['railway'], whatToChange: 'Check railway logs after a deploy.' },
    { id: 'twice', signal: 'negative', tags: ['railway'], occurrences: 2, whatToChange: 'Curl the railway health endpoint before saying a deploy is live.' },
    { id: 'copy', signal: 'negative', tags: ['railway'], whatToChange: 'Curl the railway health endpoint before saying the deploy is live.' },
    { id: 'opposite', signal: 'positive', tags: ['railway'], whatToChange: 'Saying a railway deploy is live without the health endpoint curl was fine.' },
  ];
  const ids = selectPromptLessons(lessons, 'deploy railway now').map((l) => l.id);
  assert.equal(ids[0], 'twice');
  assert.ok(!ids.includes('copy'), ids.join());
  assert.ok(!ids.includes('opposite'), ids.join());
  assert.ok(ids.includes('once'));
});

test('a thumbs-up and a thumbs-down on the same command keep only the higher ranked one', () => {
  const lessons = [
    { id: 'down', signal: 'negative', tags: ['deploy'], occurrences: 2, lastAction: { command: 'npm run deploy' }, whatToChange: 'Run tests before deploy.' },
    { id: 'up', signal: 'positive', tags: ['deploy'], lastAction: { command: 'npm run deploy' }, whatToChange: 'Deploy straight away.' },
  ];
  assert.deepEqual(selectPromptLessons(lessons, 'deploy it').map((l) => l.id), ['down']);
});

test('readJsonl with maxBytes reads only whole lines from the end', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-tail-'));
  try {
    const file = path.join(dir, 'a.jsonl');
    fs.writeFileSync(file, `${Array.from({ length: 50 }, (_, i) => JSON.stringify({ i })).join('\n')}\n`);
    const rows = readJsonl(file, { maxBytes: 40 });
    assert.ok(rows.length > 0 && rows.length < 50);
    assert.equal(rows[rows.length - 1].i, 49);
    assert.equal(readJsonl(file).length, 50);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the status line shows the effect scorecard with blocks overridden', () => {
  const json = JSON.stringify({ up: 1, down: 1, label: 'this project', lessonEffect: { injections: 8, repeatMissesPer100: 12.5 }, blockEffect: { blocks: 20, overridden: 3, overriddenPct: 15 } });
  const out = execFileSync('bash', [path.join(__dirname, '..', 'scripts', 'statusline.sh')], {
    input: '{}', encoding: 'utf8', env: { ...process.env, _TEST_THUMBGATE_STATUSLINE_HUMAN_JSON: json, NO_COLOR: '1' },
  });
  assert.match(out, /same mistake came back within 7 days after 12\.5% of 8 lessons shown, 15% of 20 blocks were bypassed by re-running the same command/);
  assert.doesNotMatch(out, /repeats\/100|effect:/, 'the old jargon is gone');
});

test('the dashboard data carries the effect report and the page renders it', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'dashboard.html'), 'utf8');
  assert.match(html, /id="effectScorecard"/);
  assert.match(html, /renderSelfImprovement\(data\.selfImprovement, data\.effect\)/);
  const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'dashboard.js'), 'utf8');
  assert.match(src, /buildEffectReport\(\{ feedbackDir, lessonEffect, lessonLift \}\)/);
  assert.match(src, /withLift: true/);
  // The rendered words, not just the function name (CodeRabbit on #5573).
  const fnSrc = html.match(/function liftText\(lift\) \{[\s\S]*?\n\}/)[0];
  const liftText = new Function(`${fnSrc}; return liftText;`)();
  assert.match(liftText({ verdict: 'helps', control: 'placebo', liftPts: 40, ci95Pts: [22.5, 57.5], arms: { relevant: { units: 40 } }, minPerArm: 10 }),
    /Lesson lift vs unrelated lessons: \+40 points \(95% CI \+22\.5 to \+57\.5\), lessons cut repeats\./);
  assert.match(liftText({ verdict: 'insufficient-data', arms: { relevant: { units: 3 } }, minPerArm: 10 }), /not enough data yet \(3 tagged/);
  assert.match(liftText({ verdict: 'unavailable' }), /unavailable/);
  assert.equal(liftText(null), '');
  assert.match(src, /computeHumanCounts\(/);
});

test('the status line names the top offenders, shows inferred thumbs apart, and says what "not counted" is', () => {
  const json = JSON.stringify({
    up: 8, down: 25, label: 'this project', filter: { raw: 61, excluded: 28, guessed: 28 },
    lessonEffect: { injections: 8, repeatMissesPer100: 12.5, topRepeats: [{ topic: 'honesty', repeats: 3 }, { topic: 'teams', repeats: 2 }] },
    blockEffect: { blocks: 20, overridden: 3, overriddenPct: 15, topGates: [{ gateId: 'interpreter_exfil', overridden: 3, blocks: 9 }] },
    allProjects: { up: 46, down: 76, stores: 7, recorded: 1038, notCounted: 916 },
  });
  const out = execFileSync('bash', [path.join(__dirname, '..', 'scripts', 'statusline.sh')], {
    input: '{}', encoding: 'utf8', env: { ...process.env, _TEST_THUMBGATE_STATUSLINE_HUMAN_JSON: json, NO_COLOR: '1' },
  });
  assert.match(out, /\(most: honesty, teams\)/);
  assert.match(out, /\(most: interpreter_exfil\)/);
  assert.match(out, /\(\+28 inferred by ThumbGate, not yours\)/);
  assert.match(out, /all projects on this machine 46👍 76👎 \(\+916 auto-recorded rows, not thumbs\)/);
});

test('a gate bypassed 3+ times, half or more of the time, is queued for review', () => {
  const { computeBlockOverrides } = require('../scripts/lesson-effect');
  const rows = [];
  for (let i = 0; i < 4; i += 1) {
    const at = Date.parse('2026-12-08T10:00:00Z') + i * 600000;
    rows.push({ timestamp: new Date(at).toISOString(), decision: 'deny', gateId: 'noisy-gate', toolName: 'Bash', toolInput: { command: `echo ${i}` } });
    rows.push({ timestamp: new Date(at + 1000).toISOString(), decision: 'override', gateId: 'noisy-gate' });
  }
  rows.push({ timestamp: '2026-12-08T12:00:00Z', decision: 'deny', gateId: 'good-gate', toolName: 'Bash', toolInput: { command: 'rm -rf /' } });
  assert.deepEqual(computeBlockOverrides(rows).reviewQueue, ['noisy-gate']);
});

test('the status line says "recent" when it read only the tail of a large block log', () => {
  const json = JSON.stringify({ up: 1, down: 1, label: 'this project', blockEffect: { blocks: 73, overridden: 3, overriddenPct: 4.1, recentOnly: true, reviewQueue: ['noisy-gate'] } });
  const out = execFileSync('bash', [path.join(__dirname, '..', 'scripts', 'statusline.sh')], {
    input: '{}', encoding: 'utf8', env: { ...process.env, _TEST_THUMBGATE_STATUSLINE_HUMAN_JSON: json, NO_COLOR: '1' },
  });
  assert.match(out, /4\.1% of recent 73 blocks were bypassed/);
  assert.match(out, /needs review lately: noisy-gate/);
});
