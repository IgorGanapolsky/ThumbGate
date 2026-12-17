const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { TRACKABLE_DOMAINS, tagUrlsInText } = require('../scripts/social-analytics/utm');
const { validateContentForPlatforms } = require('../scripts/social-analytics/platform-limits');
const { scanForSlop } = require('../scripts/social-quality-gate');

const os = require('node:os');
const fs = require('node:fs');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-sph-'));
// Force zero-activity stats so the suppression path is exercised.
process.env.THUMBGATE_FEEDBACK_DIR = tmpDir;
test.after(() => { fs.rmSync(tmpDir, { recursive: true, force: true }); });

const {
  DAILY_ANGLES,
  STATS_FALLBACK_CHAIN,
  generatePost,
  handlePostFailure,
  isCliEntrypoint,
  isNonFatalPostFailure,
  pickStatsFallbackAngle,
  runCli,
} = require('../scripts/social-post-hourly');
const { ZernioQuotaError } = require('../scripts/social-analytics/publishers/zernio');

function withPatchedConsole(method, fn) {
  const original = console[method];
  const calls = [];
  console[method] = (...args) => calls.push(args);
  try {
    const result = fn(calls);
    if (result && typeof result.then === 'function') {
      return result.finally(() => {
        console[method] = original;
      });
    }
    console[method] = original;
    return result;
  } catch (err) {
    console[method] = original;
    throw err;
  }
}

test('daily social poster treats Zernio quota exhaustion as a controlled skip', () => {
  const error = new ZernioQuotaError('Post limit reached', {
    billingPeriod: 'monthly',
    current: 120,
    limit: 120,
    planName: 'Build',
    status: 403,
  });

  assert.equal(isNonFatalPostFailure(error), true);
});

test('daily social poster still fails on non-quota publisher errors', () => {
  assert.equal(isNonFatalPostFailure(new Error('ZERNIO_API_KEY environment variable is required')), false);
  assert.equal(isNonFatalPostFailure(new Error('Zernio API 500 for POST /posts')), false);
});

test('daily social poster logs quota exhaustion as non-fatal', () => {
  const error = new ZernioQuotaError('Post limit reached', { status: 403 });

  withPatchedConsole('warn', (calls) => {
    assert.equal(handlePostFailure(error), 0);
    assert.equal(calls.length, 2);
    assert.match(calls[0][0], /Skipped: Post limit reached/);
    assert.match(calls[1][0], /controlled skip/);
  });
});

test('daily social poster reports fatal publisher errors with exit code one', () => {
  withPatchedConsole('error', (calls) => {
    assert.equal(handlePostFailure(new Error('Zernio API 500 for POST /posts')), 1);
    assert.deepEqual(calls[0], ['[daily-post] Fatal:', 'Zernio API 500 for POST /posts']);
  });
});

test('daily social poster CLI wrapper exits only for fatal failures', async () => {
  const quotaError = new ZernioQuotaError('Post limit reached', { status: 403 });
  const exitCodes = [];

  await withPatchedConsole('warn', () => runCli({
    exit: (code) => exitCodes.push(code),
    run: async () => {
      throw quotaError;
    },
  }));

  await withPatchedConsole('error', () => runCli({
    exit: (code) => exitCodes.push(code),
    run: async () => {
      throw new Error('Zernio API 500 for POST /posts');
    },
  }));

  assert.deepEqual(exitCodes, [1]);
});

test('daily social poster detects its CLI entrypoint by filename', () => {
  const scriptPath = path.join(__dirname, '..', 'scripts', 'social-post-hourly.js');

  assert.equal(isCliEntrypoint({ filename: scriptPath }), true);
  assert.equal(isCliEntrypoint({ filename: __filename }), false);
  assert.equal(isCliEntrypoint(null), false);
});

// Zero-stats Bluesky-disaster regression guard (2026-04-21): the CEO flagged
// a public Bluesky post reading "This week ThumbGate blocked 0 mistakes,
// saving ~0 hours. Pre-action gates > post-mortem fixes." — the worst
// possible advertisement for a "pre-action check" product. Under zero-
// activity stats, the 'stats' and default branches MUST pick an evergreen
// fallback angle, NOT emit the raw post text.
test('stats angle falls back to an evergreen angle when there is no activity', () => {
  const content = generatePost('stats');
  assert.ok(
    !/blocked 0 mistakes/i.test(content),
    `stats angle must not publish "blocked 0 mistakes" in a zero-activity window; got:\n${content}`,
  );
  assert.ok(
    !/saving ~0 hours/i.test(content),
    `stats angle must not publish "saving ~0 hours" in a zero-activity window; got:\n${content}`,
  );
});

test('unknown angles also fall back to evergreen angle on zero activity', () => {
  const content = generatePost('this-angle-does-not-exist');
  assert.ok(!/blocked 0 mistakes/i.test(content));
  assert.ok(!/saving ~0 hours/i.test(content));
});

test('pickStatsFallbackAngle returns only evergreen angles with no dynamic zeros', () => {
  for (const angle of STATS_FALLBACK_CHAIN) {
    assert.ok(DAILY_ANGLES.includes(angle), `${angle} must be a real angle`);
    const content = generatePost(angle);
    assert.ok(!/\b0 mistakes\b/i.test(content));
    assert.ok(!/saving ~0 hours/i.test(content));
  }
  const picked = pickStatsFallbackAngle();
  assert.ok(STATS_FALLBACK_CHAIN.includes(picked));
});

function writeDecisions(...decisions) {
  const records = decisions.map(decision => ({ timestamp: new Date().toISOString(), decision, gateId: 'private label' }));
  records.push({ timestamp: new Date(Date.now() - 25 * 3600000).toISOString(), decision: 'deny' });
  fs.writeFileSync(path.join(tmpDir, 'metered-usage.jsonl'), records.map(row => JSON.stringify(row)).join('\n'));
}

test('each angle offers one concrete next step and fits the text platforms after attribution', () => {
  writeDecisions('deny', 'warn');
  const routes = {
    'horror-story': '/host-matrix',
    educational: '/host-matrix',
    'product-demo': '/install',
    'hot-take': '/host-matrix',
    tip: '/install',
    stats: '/host-matrix',
  };
  for (const angle of DAILY_ANGLES) {
    const content = generatePost(angle);
    if (angle === 'product-demo') assert.match(content, /thumbgate decision-check/);
    assert.deepEqual(scanForSlop(content).findings, []);
    assert.doesNotMatch(content, /today|most common|physically|hours saved|npx thumbgate|git push --force/i);
    if (angle === 'hot-take') {
      assert.match(content, /warning/i);
      assert.match(content, /thumbs-down.*can block/i);
    }
    const links = content.match(/https:\/\/\S+/g) || [];
    if (angle === 'community') {
      assert.equal(links.length, 0);
      assert.match(content, /Which two file paths/);
    } else {
      assert.equal(links.length, 1, content);
      const url = new URL(links[0]);
      assert.equal(url.origin, 'https://thumbgate.ai');
      assert.ok(TRACKABLE_DOMAINS.includes(url.hostname));
      assert.equal(url.pathname, routes[angle]);
      if (url.pathname === '/install') assert.equal(url.hash, '#github-tarball');
      assert.ok(fs.existsSync(path.join(__dirname, '..', 'public', routes[angle] + '.html')));
    }
    for (const platform of ['twitter', 'linkedin']) {
      const tagged = tagUrlsInText(content, { source: platform, medium: 'organic_social', campaign: 'daily' });
      assert.deepEqual(validateContentForPlatforms(tagged, [{ platform }]).rejected, [], tagged);
    }
  }
});

test('the daily draft distinguishes logged denials and warnings without extrapolating time saved', () => {
  writeDecisions('deny', 'deny', 'deny', 'warn');
  const mixed = generatePost('stats');
  assert.match(mixed, /3 denials and 1 warning in the last 24 hours/);
  assert.doesNotMatch(mixed, /private label|saved|savings|mistakes/i);
  writeDecisions('warn', 'warn');
  assert.match(generatePost('stats'), /recorded 2 warnings in the last 24 hours/);
  writeDecisions('deny');
  assert.match(generatePost('stats'), /recorded 1 denial in the last 24 hours/);
  writeDecisions('allow', 'invalid');
  assert.equal(generatePost('stats'), generatePost(pickStatsFallbackAngle()));
});
