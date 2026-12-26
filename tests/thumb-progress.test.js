'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const {
  computeThumbProgress,
  formatProgressStatusLine,
} = require('../scripts/thumb-progress');
const {
  resolveEffects,
  resolveAllEffects,
  runCli,
} = require('../scripts/statusline-effects');
const { generateDashboard, printDashboard } = require('../scripts/dashboard');
const { generateProjectDashboard } = require('../scripts/project-dashboard');

const ROOT = path.join(__dirname, '..');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeJsonl(filePath, rows) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
}

function stripAnsi(text) {
  return String(text || '').replace(/\u001b\[[0-9;]*m/g, '');
}

test('computeThumbProgress returns honest zeros on empty local logs (no fake scores)', () => {
  const result = computeThumbProgress({});
  assert.equal(result.lessonsTaught, 0);
  assert.equal(result.repeatsBlocked, 0);
  assert.equal(result.cleanStreak, 0);
  assert.equal(result.bestStreak, 0);
  assert.equal(result.hasData, false);
  assert.equal(result.source, 'local-data');
  assert.equal(formatProgressStatusLine(result), '');
});

test('computeThumbProgress counts real lessons, real blocked repeats, and clean action streak resetting on human thumbs down', () => {
  const memories = [
    { id: 'mem_1', category: 'error', title: 'Never force push main' },
    { id: 'mem_1', category: 'error', title: 'Duplicate id ignored' },
    { id: 'mem_2', category: 'learning', title: 'Run tests before PR' },
    { id: 'mem_3', category: 'note', title: 'Non-lesson category ignored' },
  ];
  const audit = [
    { id: 'a1', decision: 'allow', timestamp: '2026-12-26T10:00:00.000Z' },
    { id: 'a2', decision: 'allow', timestamp: '2026-12-26T10:01:00.000Z' },
    { id: 'a3', decision: 'allow', timestamp: '2026-12-26T10:02:00.000Z' },
    // Human thumbs-down happens at 10:03 -> streak resets to 0 (bestStreak stays 3)
    { id: 'a4', decision: 'allow', timestamp: '2026-12-26T10:04:00.000Z' },
    { id: 'a5', decision: 'deny', timestamp: '2026-12-26T10:05:00.000Z' },
    { id: 'a6', decision: 'block', timestamp: '2026-12-26T10:06:00.000Z' },
    { id: 'a6', decision: 'block', timestamp: '2026-12-26T10:06:00.000Z' }, // dup id
    { id: 'a7', decision: 'warn', timestamp: '2026-12-26T10:07:00.000Z' },
    { id: 'a8', decision: 'allow', timestamp: '2026-12-26T10:08:00.000Z' },
  ];
  const feedback = [
    // Real human thumbs-down at 10:03 resets streak
    { id: 'fb_1', signal: 'negative', reviewOrigin: 'human', tags: ['user-prompt-thumbs'], timestamp: '2026-12-26T10:03:00.000Z' },
    // Automated audit-trail row at 10:09 must NOT reset human streak
    { id: 'fb_auto', signal: 'negative', reviewOrigin: 'automated', tags: ['audit-trail'], timestamp: '2026-12-26T10:09:00.000Z' },
    // Guessed fallback row at 10:10 must NOT reset human streak
    { id: 'fb_guess', signal: 'negative', reviewOrigin: 'human', tags: ['auto-capture-fallback'], timestamp: '2026-12-26T10:10:00.000Z' },
  ];

  const progress = computeThumbProgress({
    memoryEntries: memories,
    auditEntries: audit,
    feedbackEntries: feedback,
  });

  assert.equal(progress.lessonsTaught, 2);
  assert.equal(progress.errorLessons, 1);
  assert.equal(progress.learningLessons, 1);
  assert.equal(progress.repeatsBlocked, 2);
  assert.equal(progress.cleanStreak, 2);
  assert.equal(progress.bestStreak, 3);
  assert.equal(progress.lastResetAt, '2026-12-26T10:03:00.000Z');
  assert.equal(
    formatProgressStatusLine(progress),
    'Feedback loop: 2 lessons taught · 2 repeats blocked · 2 clean streak'
  );
});

test('computeThumbProgress resets streak to 0 when human thumbs down is newest or ties millisecond timestamp', () => {
  const ts = '2026-12-26T11:00:00.000Z';
  const progress = computeThumbProgress({
    auditEntries: [
      { id: 'a1', decision: 'allow', timestamp: '2026-12-26T10:59:00.000Z' },
      { id: 'a2', decision: 'allow', timestamp: ts },
    ],
    feedbackEntries: [
      { id: 'fb_down', signal: 'down', reviewOrigin: 'human', timestamp: ts },
    ],
  });
  assert.equal(progress.cleanStreak, 0);
  assert.equal(progress.bestStreak, 2);
  assert.equal(progress.lastResetAt, ts);
});

test('all effects are on by default and each setting toggles independently or via master switch', () => {
  const home = makeTempDir('tg-progress-fx-');
  try {
    const env = { HOME: home };
    assert.deepEqual(resolveAllEffects(env), {
      gamify: true,
      flash: true,
      statusProgress: true,
      dashboardProgress: true,
    });
    // Backwards-compatible contract for PR #7017
    assert.deepEqual(resolveEffects(env), { gamify: true, flash: true });

    runCli(['--progress', 'off'], env, () => {});
    assert.deepEqual(resolveAllEffects(env), {
      gamify: true,
      flash: true,
      statusProgress: false,
      dashboardProgress: true,
    });

    runCli(['--dashboard-progress', 'off'], env, () => {});
    assert.deepEqual(resolveAllEffects(env), {
      gamify: true,
      flash: true,
      statusProgress: false,
      dashboardProgress: false,
    });

    runCli(['--progress', 'on', '--dashboard-progress', 'on'], env, () => {});
    assert.deepEqual(resolveAllEffects(env), {
      gamify: true,
      flash: true,
      statusProgress: true,
      dashboardProgress: true,
    });

    // Master off disables every individual effect
    runCli(['off'], env, () => {});
    assert.deepEqual(resolveAllEffects(env), {
      gamify: false,
      flash: false,
      statusProgress: false,
      dashboardProgress: false,
    });

    // Env overrides take precedence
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

    writeJsonl(path.join(fbDir, 'memory-log.jsonl'), [
      { id: 'm1', category: 'error', title: 'Do not force push', timestamp: '2026-12-26T09:00:00.000Z' },
    ]);
    writeJsonl(path.join(fbDir, 'audit-trail.jsonl'), [
      { id: 'a1', decision: 'deny', gateId: 'force-push', timestamp: '2026-12-26T09:05:00.000Z' },
      { id: 'a2', decision: 'allow', toolName: 'Read', timestamp: '2026-12-26T09:06:00.000Z' },
      { id: 'a3', decision: 'allow', toolName: 'Edit', timestamp: '2026-12-26T09:07:00.000Z' },
      { id: 'a4', decision: 'allow', toolName: 'Bash', timestamp: '2026-12-26T09:08:00.000Z' },
    ]);
    writeJsonl(path.join(fbDir, 'feedback-log.jsonl'), [
      { id: 'f1', signal: 'positive', reviewOrigin: 'human', tags: ['user-prompt-thumbs'], context: 'good', timestamp: '2026-12-26T09:04:00.000Z' },
    ]);

    const run = (extraEnv = {}) => execFileSync('bash', [path.join(ROOT, 'scripts', 'statusline.sh')], {
      cwd: project,
      input: JSON.stringify({ cwd: project }),
      env: {
        PATH: process.env.PATH,
        HOME: home,
        THUMBGATE_FEEDBACK_DIR: fbDir,
        THUMBGATE_STATUSLINE_PLAIN: '1',
        ...extraEnv,
      },
      encoding: 'utf8',
    });

    const out = stripAnsi(run());
    const lines = out.trim().split('\n');
    assert.equal(lines.length, 2, `expected main line + 1 short progress line, got:\n${out}`);
    assert.equal(
      lines[1],
      'Feedback loop: 1 lesson taught · 1 repeat blocked · 3 clean streak'
    );

    // Turning off progress line removes line 2
    const progressOff = stripAnsi(run({ THUMBGATE_STATUSLINE_PROGRESS: '0' }));
    assert.equal(progressOff.trim().split('\n').length, 1);
    assert.doesNotMatch(progressOff, /Feedback loop:/);

    // Turning off master switch also removes line 2
    const masterOff = stripAnsi(run({ THUMBGATE_STATUSLINE_GAMIFY: '0' }));
    assert.equal(masterOff.trim().split('\n').length, 1);
    assert.doesNotMatch(masterOff, /Feedback loop:/);

    // Logging a human thumbs-down resets the clean streak to 0
    fs.appendFileSync(
      path.join(fbDir, 'feedback-log.jsonl'),
      `${JSON.stringify({ id: 'f2', signal: 'negative', reviewOrigin: 'human', tags: ['user-prompt-thumbs'], context: 'bad', timestamp: '2026-12-26T09:09:00.000Z' })}\n`
    );
    const afterDown = stripAnsi(run());
    assert.equal(
      afterDown.trim().split('\n')[1],
      'Feedback loop: 1 lesson taught · 1 repeat blocked · 0 clean streak'
    );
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
    writeJsonl(path.join(fbDir, 'feedback-log.jsonl'), [
      { ...projA, id: 'f1', signal: 'negative', reviewOrigin: 'human', timestamp: '2026-12-26T08:09:00.000Z' },
    ]);

    const dash = generateDashboard(fbDir, { env: { HOME: home } });
    assert.equal(dash.thumbProgress.lessonsTaught, 2);
    assert.equal(dash.thumbProgress.repeatsBlocked, 1);
    assert.equal(dash.thumbProgress.cleanStreak, 2);
    assert.equal(dash.progressEffects.dashboardProgress, true);

    const projDash = generateProjectDashboard(fbDir, { projectKey: projA.projectKey, humanOnly: true, env: { HOME: home } });
    assert.equal(projDash.thumbProgress.lessonsTaught, 2);
    assert.equal(projDash.thumbProgress.repeatsBlocked, 1);
    assert.equal(projDash.thumbProgress.cleanStreak, 2);

    // Terminal printDashboard shows progress when enabled and hides when disabled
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
    assert.match(printedOn, /Repeats Blocked\s*:\s*1/);
    assert.match(printedOn, /Clean Streak\s*:\s*2/);

    const printedOff = capturePrint({ ...dash, progressEffects: { ...dash.progressEffects, dashboardProgress: false } });
    assert.doesNotMatch(printedOff, /Feedback Loop Progress/);

    // Dashboard HTML contains panel, native switches, and renderer
    const html = fs.readFileSync(path.join(ROOT, 'public', 'dashboard.html'), 'utf8');
    assert.match(html, /id="thumbProgressPanel"/);
    assert.match(html, /id="tpLessonsTaught"/);
    assert.match(html, /id="tpRepeatsBlocked"/);
    assert.match(html, /id="tpCleanStreak"/);
    assert.match(html, /id="fxMaster" type="checkbox" switch checked/);
    assert.match(html, /id="fxDashboardProgress" type="checkbox" switch checked/);
    assert.match(html, /id="fxStatusProgress" type="checkbox" switch checked/);
    assert.match(html, /id="fxFlash" type="checkbox" switch checked/);
    assert.match(html, /function renderThumbProgress\(progress, effects\)/);
    assert.match(html, /Feedback loop progress/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('local dashboard API /v1/settings/effects reads and persists toggles on loopback', async () => {
  const home = makeTempDir('tg-api-fx-');
  const fbDir = path.join(home, '.thumbgate');
  fs.mkdirSync(fbDir, { recursive: true });
  const origHome = process.env.HOME;
  const origFbDir = process.env.THUMBGATE_FEEDBACK_DIR;
  const origApiKey = process.env.THUMBGATE_API_KEY;
  process.env.HOME = home;
  process.env.THUMBGATE_FEEDBACK_DIR = fbDir;
  process.env.THUMBGATE_API_KEY = 'tg_test_local_effects_key';

  const { startServer } = require('../src/api/server');
  const { server, port } = await startServer({ host: '127.0.0.1', port: 0, apiKey: 'tg_test_local_effects_key' });

  const request = (method, urlPath, body) => new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: urlPath,
      method,
      headers: {
        Authorization: 'Bearer tg_test_local_effects_key',
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
      },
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
    assert.equal(initial.json.ok, true);
    assert.equal(initial.json.editable, true);
    assert.deepEqual(initial.json.effects, {
      gamify: true,
      flash: true,
      statusProgress: true,
      dashboardProgress: true,
    });

    const updated = await request('POST', '/v1/settings/effects', { statusProgress: false, dashboardProgress: false });
    assert.equal(updated.status, 200);
    assert.equal(updated.json.effects.statusProgress, false);
    assert.equal(updated.json.effects.dashboardProgress, false);
    assert.equal(updated.json.effects.flash, true);

    const dash = await request('GET', '/v1/dashboard');
    assert.equal(dash.status, 200);
    assert.equal(dash.json.progressEffects.dashboardProgress, false);
    assert.equal(dash.json.thumbProgress.source, 'local-data');
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    if (origHome === undefined) delete process.env.HOME; else process.env.HOME = origHome;
    if (origFbDir === undefined) delete process.env.THUMBGATE_FEEDBACK_DIR; else process.env.THUMBGATE_FEEDBACK_DIR = origFbDir;
    if (origApiKey === undefined) delete process.env.THUMBGATE_API_KEY; else process.env.THUMBGATE_API_KEY = origApiKey;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('new progress copy says feedback loop and never reinforcement learning', () => {
  const files = [
    path.join(ROOT, 'scripts', 'thumb-progress.js'),
    path.join(ROOT, 'scripts', 'statusline-effects.js'),
    path.join(ROOT, 'public', 'dashboard.html'),
  ];
  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(content, /reinforcement\s+learning/i, `${path.relative(ROOT, file)} must never say reinforcement learning`);
  }
  const progressSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'thumb-progress.js'), 'utf8');
  assert.match(progressSrc, /Feedback loop:/);
});
