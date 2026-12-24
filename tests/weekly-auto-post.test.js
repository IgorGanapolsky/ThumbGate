const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-wap-'));
process.env.THUMBGATE_FEEDBACK_DIR = tmpDir;

const wp = require('../scripts/weekly-auto-post');

test.after(() => { fs.rmSync(tmpDir, { recursive: true, force: true }); });

// === Generate Post File ===
// With THUMBGATE_FEEDBACK_DIR pointed at a fresh tmp, there is no activity,
// so the generator MUST suppress the post — no file written, no content to
// publish. This is the 2026-04-21 Bluesky-disaster regression guard.
test('generateWeeklyPostFile suppresses zero-activity windows (no file written)', () => {
  const r = wp.generateWeeklyPostFile({ periodDays: 7 });
  assert.equal(r.suppressed, true);
  assert.equal(r.filePath, null);
  assert.equal(r.filename, null);
  assert.ok(r.date);
  assert.ok(r.stats);
  assert.match(r.suppressedReason, /no activity/);
});

test('generateWeeklyPostFile returns numeric stats even when suppressed', () => {
  const r = wp.generateWeeklyPostFile({ periodDays: 1 });
  assert.equal(typeof r.stats.blockedCount, 'number');
  assert.equal(typeof r.stats.hoursSaved, 'number');
});

// === Run Weekly Post (dry run) ===
test('runWeeklyPost dry run on zero-activity window returns suppressed', async () => {
  const r = await wp.runWeeklyPost({ periodDays: 7, dryRun: true });
  assert.equal(r.suppressed, true);
  assert.equal(r.posted, false);
  assert.equal(r.postResult, null);
  assert.equal(r.zernioResult, null);
  assert.equal(r.generated.filePath, null);
});

test('runWeeklyPost does NOT attempt to publish when suppressed', async () => {
  // Even with dryRun:false, a suppressed generation must short-circuit BEFORE
  // any publisher is imported/called. This is the critical guarantee that
  // blocks a "blocked 0 mistakes" post from reaching Bluesky/X/LinkedIn.
  const r = await wp.runWeeklyPost({ periodDays: 7, dryRun: false });
  assert.equal(r.suppressed, true);
  assert.equal(r.posted, false);
  assert.equal(r.zernioResult, null);
  assert.equal(r.postResult, null);
});

// === Schedule ===
test('createWeeklyPostSchedule creates monday 10am schedule', () => {
  const r = wp.createWeeklyPostSchedule({ day: 'monday', time: '10:00', dryRun: true });
  assert.ok(r.success);
  assert.equal(r.schedule.id, 'thumbgate-weekly-post');
  assert.equal(r.schedule.schedule, 'weekly monday 10:00');
  assert.ok(r.schedule.command.includes('runWeeklyPost'));
});

// === List Posts ===
test('listWeeklyPosts returns generated files', () => {
  // Seed a fixture directly because the generator now refuses to write when
  // there is no activity in the window (anti-zero-stats-post guard).
  fs.mkdirSync(wp.POSTS_DIR, { recursive: true });
  const fixturePath = path.join(wp.POSTS_DIR, 'weekly-stats-2099-01-01.md');
  fs.writeFileSync(fixturePath, '---\ntitle: fixture\n---\n\nseed\n');
  try {
    const posts = wp.listWeeklyPosts();
    assert.ok(posts.length >= 1);
    assert.ok(posts[0].filename.endsWith('.md'));
    assert.ok(posts[0].date);
  } finally {
    fs.unlinkSync(fixturePath);
  }
});

// === POSTS_DIR ===
test('POSTS_DIR is under .thumbgate', () => {
  assert.ok(wp.POSTS_DIR.includes('.thumbgate'));
});

// ---- the publishing path: stats present, publishers faked ------------------------------------
// weekly-auto-post binds POSTS_DIR (from $HOME) and the stats generator at require time, so each
// scenario loads a fresh copy with HOME pointed at a temp folder and the collaborators replaced.

const Module = require('node:module');

function loadFresh({ stats, post = 'Blocked 12 mistakes this week.', zernio, postEverywhere }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-wap-home-'));
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  const scriptsDir = path.join(__dirname, '..', 'scripts');
  const replaced = new Map();
  const fake = (relative, exports) => {
    const resolved = require.resolve(path.join(scriptsDir, relative));
    replaced.set(resolved, require.cache[resolved]);
    const mod = new Module(resolved);
    mod.filename = resolved;
    mod.loaded = true;
    mod.exports = exports;
    require.cache[resolved] = mod;
  };
  fake('daily-digest', { generateWeeklyStatsPost: () => ({ post, stats: stats || { blockedCount: 12, hoursSaved: 3 }, suppressed: false }) });
  if (zernio) fake('social-analytics/publishers/zernio', zernio);
  if (postEverywhere) fake('post-everywhere', postEverywhere);
  const target = require.resolve(path.join(scriptsDir, 'weekly-auto-post'));
  const previousTarget = require.cache[target];
  delete require.cache[target];
  const loaded = require(target);
  return {
    wp: loaded,
    home,
    restore() {
      if (previousTarget) require.cache[target] = previousTarget; else delete require.cache[target];
      for (const [resolved, original] of replaced) {
        if (original) require.cache[resolved] = original; else delete require.cache[resolved];
      }
      if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

test('generateWeeklyPostFile writes a post-everywhere file with frontmatter, the post and hashtags', () => {
  const ctx = loadFresh({});
  try {
    const r = ctx.wp.generateWeeklyPostFile({ periodDays: 7 });
    assert.equal(r.suppressed, false);
    assert.equal(r.filename, `weekly-stats-${r.date}.md`);
    assert.equal(r.filePath, path.join(ctx.wp.POSTS_DIR, r.filename));
    assert.ok(ctx.wp.POSTS_DIR.startsWith(ctx.home), 'posts go under the user home, not the repo');
    const body = fs.readFileSync(r.filePath, 'utf8');
    assert.equal(body, [
      '---',
      `title: ThumbGate Weekly Stats — ${r.date}`,
      'platform: x',
      'tags: thumbgate, ai-agents, build-in-public',
      '---',
      '',
      'Blocked 12 mistakes this week.',
      '',
      '#ThumbGate #AIAgents #BuildInPublic',
    ].join('\n'));
    assert.match(r.date, /^\d{4}-\d{2}-\d{2}$/);
  } finally {
    ctx.restore();
  }
});

test('runWeeklyPost publishes through Zernio once and does not touch post-everywhere when Zernio works', async () => {
  const calls = [];
  const ctx = loadFresh({
    zernio: { publishToAllPlatforms: async (text) => { calls.push(['zernio', text]); return { ok: true }; } },
    postEverywhere: { postEverywhere: async () => { calls.push(['post-everywhere']); return {}; } },
  });
  try {
    const r = await ctx.wp.runWeeklyPost({ periodDays: 7, platforms: ['x'] });
    assert.deepEqual(calls, [['zernio', 'Blocked 12 mistakes this week.']]);
    assert.equal(r.posted, true);
    assert.equal(r.suppressed, false);
    assert.equal(r.dryRun, false);
    assert.deepEqual(r.zernioResult, { ok: true });
    assert.equal(r.postResult, null);
  } finally {
    ctx.restore();
  }
});

test('runWeeklyPost falls back to post-everywhere only when Zernio errors AND platforms were requested', async () => {
  const seen = [];
  const make = () => loadFresh({
    zernio: { publishToAllPlatforms: async () => { throw new Error('zernio down'); } },
    postEverywhere: { postEverywhere: async (file, options) => { seen.push({ file, options }); return { sent: true }; } },
  });

  const withPlatforms = make();
  try {
    const r = await withPlatforms.wp.runWeeklyPost({ platforms: ['x', 'linkedin'] });
    assert.deepEqual(r.zernioResult, { error: 'zernio down' });
    assert.deepEqual(r.postResult, { sent: true });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].file, r.generated.filePath);
    assert.deepEqual(seen[0].options, { platforms: ['x', 'linkedin'], dryRun: false });
  } finally {
    withPlatforms.restore();
  }

  seen.length = 0;
  const noPlatforms = make();
  try {
    const r = await noPlatforms.wp.runWeeklyPost({});
    assert.deepEqual(r.zernioResult, { error: 'zernio down' });
    assert.equal(r.postResult, null, 'no platforms requested means no fallback');
    assert.equal(seen.length, 0);
  } finally {
    noPlatforms.restore();
  }
});

test('runWeeklyPost reports a failing fallback as an error result instead of throwing', async () => {
  const ctx = loadFresh({
    zernio: { publishToAllPlatforms: async () => { throw new Error('zernio down'); } },
    postEverywhere: { postEverywhere: async () => { throw new Error('x rejected'); } },
  });
  try {
    const r = await ctx.wp.runWeeklyPost({ platforms: ['x'] });
    assert.deepEqual(r.postResult, { error: 'x rejected' });
  } finally {
    ctx.restore();
  }
});

test('runWeeklyPost with dryRun writes the file but publishes nowhere', async () => {
  const calls = [];
  const ctx = loadFresh({
    zernio: { publishToAllPlatforms: async () => { calls.push('zernio'); return {}; } },
    postEverywhere: { postEverywhere: async () => { calls.push('post-everywhere'); return {}; } },
  });
  try {
    const r = await ctx.wp.runWeeklyPost({ dryRun: true, platforms: ['x'] });
    assert.deepEqual(calls, []);
    assert.equal(r.posted, false, 'a dry run never reports posted');
    assert.equal(r.dryRun, true);
    assert.equal(r.zernioResult, null);
    assert.equal(r.postResult, null);
    assert.ok(fs.existsSync(r.generated.filePath), 'the file is still generated');
  } finally {
    ctx.restore();
  }
});

test('createWeeklyPostSchedule puts the day and time in the schedule and a runnable command', () => {
  const r = wp.createWeeklyPostSchedule({ day: 'friday', time: '16:30', dryRun: true });
  assert.ok(r.success);
  assert.equal(r.schedule.schedule, 'weekly friday 16:30');
  assert.match(r.schedule.description, /every friday at 16:30/);
  assert.equal(r.schedule.name, 'ThumbGate Weekly Build-in-Public Post');
  assert.ok(r.schedule.command.includes('"dryRun":true'), 'dryRun is passed through to the scheduled run');
  assert.ok(r.schedule.command.includes(JSON.stringify(require.resolve('../scripts/weekly-auto-post'))));
});

test('listWeeklyPosts lists only markdown files, newest first, with their dates', () => {
  const ctx = loadFresh({});
  try {
    fs.mkdirSync(ctx.wp.POSTS_DIR, { recursive: true });
    for (const name of ['weekly-stats-2026-01-05.md', 'weekly-stats-2026-03-09.md', 'weekly-stats-2026-02-02.md', 'notes.txt', 'undated.md']) {
      fs.writeFileSync(path.join(ctx.wp.POSTS_DIR, name), 'x');
    }
    const posts = ctx.wp.listWeeklyPosts();
    assert.deepEqual(posts.map((p) => p.filename), [
      'weekly-stats-2026-03-09.md', 'weekly-stats-2026-02-02.md', 'weekly-stats-2026-01-05.md', 'undated.md',
    ]);
    assert.deepEqual(posts.map((p) => p.date), ['2026-03-09', '2026-02-02', '2026-01-05', null]);
    assert.equal(posts[0].path, path.join(ctx.wp.POSTS_DIR, 'weekly-stats-2026-03-09.md'));
  } finally {
    ctx.restore();
  }
});

test('createWeeklyPostSchedule defaults to a live (not dry) Monday 10:00 run', () => {
  const r = wp.createWeeklyPostSchedule({});
  assert.equal(r.schedule.schedule, 'weekly monday 10:00');
  assert.ok(r.schedule.command.includes('"dryRun":false'), 'the scheduled run posts unless told otherwise');
});

test('the scheduled command runs: it prints the result as JSON with a trailing newline and exits 0', () => {
  const { spawnSync } = require('node:child_process');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-wap-cmd-'));
  try {
    const { schedule } = wp.createWeeklyPostSchedule({ dryRun: true });
    const result = spawnSync(process.execPath, ['-e', schedule.command], {
      env: { ...process.env, HOME: home, USERPROFILE: home, THUMBGATE_FEEDBACK_DIR: home }, encoding: 'utf8', timeout: 30000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.endsWith('}\n'), 'JSON followed by one newline');
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.suppressed, true, 'a window with no activity is suppressed, not posted');
    assert.equal(parsed.posted, false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
