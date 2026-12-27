'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { computeThumbProgress, formatProgressStatusLine } = require('../scripts/thumb-progress');
const { resolveEffects, resolveAllEffects, runCli } = require('../scripts/statusline-effects');
const { generateDashboard, printDashboard } = require('../scripts/dashboard');
const { generateProjectDashboard } = require('../scripts/project-dashboard');

const ROOT = path.join(__dirname, '..');
const makeTempDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const stripAnsi = (text) => String(text || '').replace(/\u001b\[[0-9;]*m/g, '');
function writeJsonl(filePath, rows) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
}

test('computeThumbProgress returns honest zeros on empty local logs (no fake scores)', () => {
  const result = computeThumbProgress({});
  assert.deepEqual(
    { lessonsTaught: result.lessonsTaught, repeatsBlocked: result.repeatsBlocked, cleanStreak: result.cleanStreak, bestStreak: result.bestStreak, hasData: result.hasData, source: result.source },
    { lessonsTaught: 0, repeatsBlocked: 0, cleanStreak: 0, bestStreak: 0, hasData: false, source: 'local-data' }
  );
  assert.equal(formatProgressStatusLine(result), '');
});

test('computeThumbProgress counts real lessons, real blocked repeats, and clean action streak resetting on human thumbs down', () => {
  const progress = computeThumbProgress({
    memoryEntries: [
      { id: 'mem_1', category: 'error', title: 'Never force push main' },
      { id: 'mem_1', category: 'error', title: 'Duplicate id ignored' },
      { id: 'mem_2', category: 'learning', title: 'Run tests before PR' },
      { id: 'mem_3', category: 'note', title: 'Non-lesson category ignored' },
    ],
    auditEntries: [
      { id: 'a1', decision: 'allow', timestamp: '2026-12-26T10:00:00.000Z' },
      { id: 'a2', decision: 'allow', timestamp: '2026-12-26T10:01:00.000Z' },
      { id: 'a3', decision: 'allow', timestamp: '2026-12-26T10:02:00.000Z' },
      { id: 'a4', decision: 'allow', timestamp: '2026-12-26T10:04:00.000Z' },
      { id: 'a5', decision: 'deny', toolInput: { command: 'git reset --hard' }, timestamp: '2026-12-26T10:05:00.000Z' },
      { id: 'a6', decision: 'block', toolInput: { command: 'git reset --hard origin main' }, timestamp: '2026-12-26T10:06:00.000Z' },
      { id: 'a6', decision: 'block', toolInput: { command: 'git reset --hard origin main' }, timestamp: '2026-12-26T10:06:00.000Z' },
      { id: 'a7', decision: 'warn', timestamp: '2026-12-26T10:07:00.000Z' },
      { id: 'a8', decision: 'allow', timestamp: '2026-12-26T10:08:00.000Z' },
    ],
    feedbackEntries: [
      { id: 'fb_1', signal: 'negative', reviewOrigin: 'human', tags: ['user-prompt-thumbs'], lastAction: { tool: 'Bash', command: 'git reset --hard' }, timestamp: '2026-12-26T10:03:00.000Z' },
      { id: 'fb_auto', signal: 'negative', reviewOrigin: 'automated', tags: ['audit-trail'], timestamp: '2026-12-26T10:09:00.000Z' },
      { id: 'fb_guess', signal: 'negative', reviewOrigin: 'human', tags: ['auto-capture-fallback'], timestamp: '2026-12-26T10:10:00.000Z' },
    ],
  });
  assert.equal(progress.lessonsTaught, 2);
  assert.equal(progress.errorLessons, 1);
  assert.equal(progress.learningLessons, 1);
  assert.equal(progress.repeatsBlocked, 1);
  assert.equal(progress.actionsBlocked, 2);
  assert.equal(progress.unjoinedBlocked, 1);
  assert.equal(progress.actionsWarned, 1);
  assert.equal(progress.cleanStreak, 1);
  assert.equal(progress.bestStreak, 3);
  assert.equal(progress.lastResetAt, '2026-12-26T10:06:00.000Z'); // the last block ends the streak
  assert.equal(formatProgressStatusLine(progress), 'Feedback loop: 2 lessons taught · 1 repeat blocked · 1 clean streak');
});


test('negative fixture: denies with zero prior human corrections are never counted as repeats blocked', () => {
  const progress = computeThumbProgress({
    auditEntries: [
      { id: 'a1', decision: 'deny', gateId: 'reset-hard', toolInput: { command: 'git reset --hard' }, timestamp: '2026-12-26T10:00:00.000Z' },
      { id: 'a2', decision: 'block', gateId: 'rm-rf', toolInput: { command: 'rm -rf build' }, timestamp: '2026-12-26T10:01:00.000Z' },
    ],
    feedbackEntries: [
      { id: 'up', signal: 'positive', reviewOrigin: 'human', timestamp: '2026-12-26T09:00:00.000Z' },
      { id: 'auto', signal: 'negative', reviewOrigin: 'automated', tags: ['audit-trail'], lastAction: { command: 'git reset --hard' }, timestamp: '2026-12-26T09:30:00.000Z' },
    ],
    gateStatsBlocked: 40,
  });
  assert.equal(progress.repeatsBlocked, 0);
  assert.equal(progress.actionsBlocked, 2);
  assert.equal(progress.humanThumbsDown, 0);
  assert.equal(formatProgressStatusLine(progress), 'Feedback loop: 0 lessons taught · 2 actions blocked · 0 clean streak');
});

test('negative fixture: a block before the correction, or of a different action, is not a repeat; deny and warn shape the streak', () => {
  const progress = computeThumbProgress({
    auditEntries: [
      { id: 'a1', decision: 'allow', timestamp: '2026-12-26T10:00:00.000Z' },
      { id: 'a2', decision: 'deny', toolInput: { command: 'git reset --hard' }, timestamp: '2026-12-26T10:01:00.000Z' },
      { id: 'a3', decision: 'allow', timestamp: '2026-12-26T10:03:00.000Z' },
      { id: 'a4', decision: 'deny', toolInput: { command: 'git reset --hard' }, timestamp: '2026-12-26T10:04:00.000Z' },
      { id: 'a5', decision: 'deny', toolInput: { command: 'terraform apply' }, timestamp: '2026-12-26T10:05:00.000Z' },
      { id: 'a6', decision: 'warn', toolInput: { command: 'git reset --hard' }, timestamp: '2026-12-26T10:06:00.000Z' },
      { id: 'a7', decision: 'allow', timestamp: '2026-12-26T10:07:00.000Z' },
    ],
    feedbackEntries: [
      { id: 'down', signal: 'negative', reviewOrigin: 'human', lastAction: { tool: 'Bash', command: 'git  reset --hard' }, timestamp: '2026-12-26T10:02:00.000Z' },
    ],
  });
  assert.equal(progress.repeatsBlocked, 1, 'only the later deny of the corrected command is a repeat');
  assert.equal(progress.actionsBlocked, 3);
  assert.equal(progress.actionsWarned, 1);
  // allow, deny(reset), down(reset), allow, deny(reset), deny(reset), warn(not clean, no reset), allow => 1
  assert.equal(progress.cleanStreak, 1);
  assert.equal(formatProgressStatusLine(progress), 'Feedback loop: 0 lessons taught · 1 repeat blocked · 1 clean streak');
});

test('computeThumbProgress resets streak to 0 when human thumbs down is newest or ties millisecond timestamp', () => {
  const ts = '2026-12-26T11:00:00.000Z';
  const progress = computeThumbProgress({
    auditEntries: [
      { id: 'a1', decision: 'allow', timestamp: '2026-12-26T10:59:00.000Z' },
      { id: 'a2', decision: 'allow', timestamp: ts },
    ],
    feedbackEntries: [{ id: 'fb_down', signal: 'down', reviewOrigin: 'human', timestamp: ts }],
  });
  assert.equal(progress.cleanStreak, 0);
  assert.equal(progress.bestStreak, 2);
  assert.equal(progress.lastResetAt, ts);
});

test('all effects are on by default and each setting toggles independently or via master switch', () => {
  const home = makeTempDir('tg-progress-fx-');
  try {
    const env = { HOME: home };
    assert.deepEqual(resolveAllEffects(env), { gamify: true, flash: true, statusProgress: true, dashboardProgress: true });
    assert.deepEqual(resolveEffects(env), { gamify: true, flash: true });

    runCli(['--progress', 'off'], env, () => {});
    assert.deepEqual(resolveAllEffects(env), { gamify: true, flash: true, statusProgress: false, dashboardProgress: true });

    runCli(['--dashboard-progress', 'off'], env, () => {});
    assert.deepEqual(resolveAllEffects(env), { gamify: true, flash: true, statusProgress: false, dashboardProgress: false });

    runCli(['--progress', 'on', '--dashboard-progress', 'on'], env, () => {});
    assert.deepEqual(resolveAllEffects(env), { gamify: true, flash: true, statusProgress: true, dashboardProgress: true });

    runCli(['off'], env, () => {});
    assert.deepEqual(resolveAllEffects(env), { gamify: false, flash: false, statusProgress: false, dashboardProgress: false });

    runCli(['on'], env, () => {});
    assert.equal(resolveAllEffects({ ...env, THUMBGATE_STATUSLINE_PROGRESS: '0' }).statusProgress, false);
    assert.equal(resolveAllEffects({ ...env, THUMBGATE_DASHBOARD_PROGRESS: '0' }).dashboardProgress, false);
    assert.equal(resolveAllEffects({ ...env, THUMBGATE_STATUSLINE_GAMIFY: '0' }).dashboardProgress, false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('statusline.sh prints one short feedback-loop progress line from real local data and respects toggles', () => {
  const home = makeTempDir('tg-sl-progress-');
  const project = path.join(home, 'proj');
  const fbDir = path.join(project, '.thumbgate');
  try {
    fs.mkdirSync(fbDir, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: project });
    writeJsonl(path.join(fbDir, 'memory-log.jsonl'), [{ id: 'm1', category: 'error', title: 'Do not force push', timestamp: '2026-12-26T09:00:00.000Z' }]);
    writeJsonl(path.join(fbDir, 'audit-trail.jsonl'), [
      { id: 'a1', decision: 'deny', gateId: 'reset-hard', timestamp: '2026-12-26T09:05:00.000Z' },
      { id: 'a2', decision: 'allow', toolName: 'Read', timestamp: '2026-12-26T09:06:00.000Z' },
      { id: 'a3', decision: 'allow', toolName: 'Edit', timestamp: '2026-12-26T09:07:00.000Z' },
      { id: 'a4', decision: 'allow', toolName: 'Bash', timestamp: '2026-12-26T09:08:00.000Z' },
    ]);
    writeJsonl(path.join(fbDir, 'feedback-log.jsonl'), [{ id: 'f1', signal: 'positive', reviewOrigin: 'human', tags: ['user-prompt-thumbs'], context: 'good', timestamp: '2026-12-26T09:04:00.000Z' }]);

    const run = (extraEnv = {}) => execFileSync('bash', [path.join(ROOT, 'scripts', 'statusline.sh')], {
      cwd: project,
      input: JSON.stringify({ cwd: project }),
      env: { PATH: process.env.PATH, HOME: home, THUMBGATE_FEEDBACK_DIR: fbDir, THUMBGATE_STATUSLINE_PLAIN: '1', ...extraEnv },
      encoding: 'utf8',
    });

    const lines = stripAnsi(run()).trim().split('\n');
    assert.equal(lines.length, 2);
    // The only thumb is a thumbs-up, so the deny is an action blocked, not a repeat of a correction.
    assert.equal(lines[1], 'Feedback loop: 1 lesson taught · 1 action blocked · 3 clean streak');

    const progressOff = stripAnsi(run({ THUMBGATE_STATUSLINE_PROGRESS: '0' }));
    assert.equal(progressOff.trim().split('\n').length, 1);
    assert.doesNotMatch(progressOff, /Feedback loop:/);

    const masterOff = stripAnsi(run({ THUMBGATE_STATUSLINE_GAMIFY: '0' }));
    assert.equal(masterOff.trim().split('\n').length, 1);
    assert.doesNotMatch(masterOff, /Feedback loop:/);

    fs.appendFileSync(path.join(fbDir, 'feedback-log.jsonl'), `${JSON.stringify({ id: 'f2', signal: 'negative', reviewOrigin: 'human', tags: ['user-prompt-thumbs'], context: 'bad', timestamp: '2026-12-26T09:09:00.000Z' })}\n`);
    // The later thumbs-down recorded no command, so the earlier deny still cannot be joined to it.
    assert.equal(stripAnsi(run()).trim().split('\n')[1], 'Feedback loop: 1 lesson taught · 1 action blocked · 0 clean streak');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('local dashboard (generateDashboard, generateProjectDashboard, printDashboard, and HTML) exposes honest progress and respects toggles', () => {
  const { projectFromRemote } = require('../scripts/project-identity');
  const projA = projectFromRemote('https://github.com/fixture/thumb-progress-a');
  const home = makeTempDir('tg-dash-progress-');
  const fbDir = path.join(home, '.thumbgate');
  try {
    writeJsonl(path.join(fbDir, 'memory-log.jsonl'), [
      { ...projA, id: 'm1', category: 'error', title: 'Lesson 1', timestamp: '2026-12-26T08:00:00.000Z' },
      { ...projA, id: 'm2', category: 'learning', title: 'Lesson 2', timestamp: '2026-12-26T08:05:00.000Z' },
    ]);
    writeJsonl(path.join(fbDir, 'audit-trail.jsonl'), [
      { ...projA, id: 'a1', decision: 'deny', gateId: 'g1', timestamp: '2026-12-26T08:10:00.000Z' },
      { ...projA, id: 'a2', decision: 'allow', toolName: 'Bash', timestamp: '2026-12-26T08:11:00.000Z' },
      { ...projA, id: 'a3', decision: 'allow', toolName: 'Edit', timestamp: '2026-12-26T08:12:00.000Z' },
    ]);
    writeJsonl(path.join(fbDir, 'feedback-log.jsonl'), [{ ...projA, id: 'f1', signal: 'negative', reviewOrigin: 'human', timestamp: '2026-12-26T08:09:00.000Z' }]);

    const dash = generateDashboard(fbDir, { env: { HOME: home } });
    assert.deepEqual([dash.thumbProgress.lessonsTaught, dash.thumbProgress.repeatsBlocked, dash.thumbProgress.actionsBlocked, dash.thumbProgress.cleanStreak], [2, 0, 1, 2]);
    assert.equal(dash.progressEffects.dashboardProgress, true);

    const projDash = generateProjectDashboard(fbDir, { projectKey: projA.projectKey, humanOnly: true, env: { HOME: home } });
    assert.deepEqual([projDash.thumbProgress.lessonsTaught, projDash.thumbProgress.repeatsBlocked, projDash.thumbProgress.actionsBlocked, projDash.thumbProgress.cleanStreak], [2, 0, 1, 2]);

    const capturePrint = (payload) => {
      const lines = [];
      const orig = console.log;
      console.log = (...args) => lines.push(args.join(' '));
      try { printDashboard(payload); } finally { console.log = orig; }
      return lines.join('\n');
    };
    const printedOn = capturePrint(dash);
    assert.match(printedOn, /Feedback Loop Progress/);
    assert.match(printedOn, /Lessons Taught\s*:\s*2/);
    assert.match(printedOn, /Actions Blocked\s*:\s*1 \(none tied to an earlier thumbs-down\)/);
    assert.match(printedOn, /Clean Streak\s*:\s*2/);
    assert.doesNotMatch(capturePrint({ ...dash, progressEffects: { ...dash.progressEffects, dashboardProgress: false } }), /Feedback Loop Progress/);

    const html = fs.readFileSync(path.join(ROOT, 'public', 'dashboard.html'), 'utf8');
    for (const pat of [/id="thumbProgressPanel"/, /id="tpLessonsTaught"/, /id="tpRepeatsBlocked"/, /id="tpCleanStreak"/, /id="fxMaster" type="checkbox" switch checked/, /id="fxDashboardProgress" type="checkbox" switch checked/, /id="fxStatusProgress" type="checkbox" switch checked/, /id="fxFlash" type="checkbox" switch checked/, /function renderThumbProgress\(progress, effects\)/, /Feedback loop progress/]) {
      assert.match(html, pat);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('local dashboard API /v1/settings/effects reads and persists toggles on loopback', async () => {
  const home = makeTempDir('tg-api-fx-');
  const fbDir = path.join(home, '.thumbgate');
  fs.mkdirSync(fbDir, { recursive: true });
  const prev = { HOME: process.env.HOME, THUMBGATE_FEEDBACK_DIR: process.env.THUMBGATE_FEEDBACK_DIR, THUMBGATE_API_KEY: process.env.THUMBGATE_API_KEY };
  Object.assign(process.env, { HOME: home, THUMBGATE_FEEDBACK_DIR: fbDir, THUMBGATE_API_KEY: 'tg_test_local_effects_key' });

  const { startServer } = require('../src/api/server');
  const { server, port } = await startServer({ host: '127.0.0.1', port: 0, apiKey: 'tg_test_local_effects_key' });
  const request = (method, urlPath, body) => new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request({
      hostname: '127.0.0.1', port, path: urlPath, method,
      headers: { Authorization: 'Bearer tg_test_local_effects_key', ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}) },
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(data) }));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });

  try {
    const initial = await request('GET', '/v1/settings/effects');
    assert.equal(initial.status, 200);
    assert.equal(initial.json.editable, true);
    assert.deepEqual(initial.json.effects, { gamify: true, flash: true, statusProgress: true, dashboardProgress: true });

    const updated = await request('POST', '/v1/settings/effects', { statusProgress: false, dashboardProgress: false });
    assert.equal(updated.status, 200);
    assert.deepEqual(updated.json.effects, { gamify: true, flash: true, statusProgress: false, dashboardProgress: false });

    const dash = await request('GET', '/v1/dashboard');
    assert.equal(dash.status, 200);
    assert.equal(dash.json.progressEffects.dashboardProgress, false);
    assert.equal(dash.json.thumbProgress.source, 'local-data');
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('new progress copy says feedback loop and never reinforcement learning', () => {
  for (const rel of ['scripts/thumb-progress.js', 'scripts/statusline-effects.js', 'public/dashboard.html', 'scripts/dashboard.js']) {
    const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.doesNotMatch(content, /reinforcement\s+learning/i, `${rel} must never say reinforcement learning`);
  }
  assert.match(fs.readFileSync(path.join(ROOT, 'scripts', 'thumb-progress.js'), 'utf8'), /Feedback loop:/);
});

test('a block of a command the audit trail cut at 200 characters is not claimed as a repeat', () => {
  const long = 'echo ' + 'x'.repeat(220);
  const progress = computeThumbProgress({
    auditEntries: [{ id: 'a1', decision: 'deny', toolInput: { command: long.slice(0, 200) + '...' }, timestamp: '2026-12-26T10:05:00.000Z' }],
    feedbackEntries: [{ id: 'f1', signal: 'negative', reviewOrigin: 'human', tags: ['user-prompt-thumbs'], lastAction: { command: long }, timestamp: '2026-12-26T10:00:00.000Z' }],
  });
  // The kept prefix cannot prove both records name the same command, so it stays an unjoined block.
  assert.equal(progress.repeatsBlocked, 0);
  assert.equal(progress.actionsBlocked, 1);
  const prefixOnly = computeThumbProgress({
    auditEntries: [{ id: 'a1', decision: 'deny', toolInput: { command: 'npm test' }, timestamp: '2026-12-26T10:05:00.000Z' }],
    feedbackEntries: [{ id: 'f1', signal: 'negative', reviewOrigin: 'human', tags: ['user-prompt-thumbs'], lastAction: { command: 'npm test -- --watch all' }, timestamp: '2026-12-26T10:00:00.000Z' }],
  });
  assert.equal(prefixOnly.repeatsBlocked, 0, 'a short command is not a repeat of a longer, different command');
});

test('shared-store lessons and audit rows from another project are not counted in this project', () => {
  const { computeLocalProjectThumbProgress } = require('../scripts/thumb-progress');
  const { resolveLocalProject } = require('../scripts/project-identity');
  const home = makeTempDir('tg-shared-progress-');
  try {
    const shared = path.join(home, '.thumbgate');
    const projA = path.join(home, 'projA');
    const projB = path.join(home, 'projB');
    for (const dir of [shared, projA, projB]) fs.mkdirSync(dir, { recursive: true });
    for (const dir of [projA, projB]) execFileSync('git', ['init', '-q'], { cwd: dir });
    const keyB = resolveLocalProject(projB).projectKey;
    writeJsonl(path.join(shared, 'memory-log.jsonl'), [{ id: 'mB', category: 'error', title: 'B lesson', projectKey: keyB, timestamp: '2026-12-26T09:00:00.000Z' }]);
    writeJsonl(path.join(shared, 'audit-trail.jsonl'), [{ id: 'aB', decision: 'allow', projectKey: keyB, timestamp: '2026-12-26T09:01:00.000Z' }]);
    writeJsonl(path.join(shared, 'feedback-log.jsonl'), []);
    const progress = computeLocalProjectThumbProgress({ cwd: projA, projectDir: projA, env: { HOME: home, THUMBGATE_FEEDBACK_DIR: shared } });
    assert.equal(progress.lessonsTaught, 0);
    assert.equal(progress.cleanStreak, 0);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('project dashboard fallback does not treat scraper or auto-capture rows as human thumbs-down', () => {
  const home = makeTempDir('tg-pd-trust-');
  const previousHome = process.env.HOME;
  try {
    process.env.HOME = home;
    const store = path.join(home, 'store');
    fs.mkdirSync(store, { recursive: true });
    writeJsonl(path.join(store, 'audit-trail.jsonl'), [{ id: 'a1', decision: 'allow', projectKey: 'unassigned', timestamp: '2026-12-26T10:00:00.000Z' }]);
    writeJsonl(path.join(store, 'feedback-log.jsonl'), [{ id: 's1', signal: 'negative', reviewOrigin: 'human', tags: ['claude-history-sync', 'auto-capture-fallback'], projectKey: 'unassigned', timestamp: '2026-12-26T10:01:00.000Z' }]);
    const dashboard = generateProjectDashboard(store, { projectKey: 'unassigned' });
    assert.equal(dashboard.thumbProgress.humanThumbsDown, 0);
    assert.equal(dashboard.thumbProgress.cleanStreak, 1);
  } finally {
    process.env.HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});
