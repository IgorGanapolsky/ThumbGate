'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

// Isolate HOME so the free 2 captures/day counter in ~/.thumbgate/usage-limits.json
// belongs to this test run only, never the developer's or runner's real home.
const ISOLATED_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-double-thumbs-home-'));
process.env.HOME = ISOLATED_HOME;
process.env.USERPROFILE = ISOLATED_HOME;
process.on('exit', () => { try { fs.rmSync(ISOLATED_HOME, { recursive: true, force: true }); } catch (_) {} });
function freshUsageHome() {
  // Each CLI capture gets its own home, because one test makes more than 2 captures.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-double-thumbs-cli-home-'));
  return home;
}
function resetUsageCounter() {
  try { fs.rmSync(path.join(ISOLATED_HOME, '.thumbgate', 'usage-limits.json'), { force: true }); } catch (_) {}
}

const REPO_ROOT = path.resolve(__dirname, '..');
const CLI_PATH = path.join(REPO_ROOT, 'bin', 'cli.js');
const REMOTE_CAPTURE_PATH = path.join(REPO_ROOT, 'scripts', 'remote-feedback-capture.js');

const { LOUD_WORDS } = require('../scripts/feedback-quality');
const {
  VALID_STRENGTHS,
  normalizeFeedbackStrength,
  validateFeedbackMemory,
  resolveFeedbackAction,
} = require('../scripts/feedback-schema');
const { isTypedThumbsDown } = require('../scripts/feedback-history-distiller');
const { captureFeedback } = require('../scripts/feedback-loop');
const { findNearDuplicate } = require('../scripts/feedback-actor');
const { mergeIntoExisting } = require('../scripts/lesson-synthesis');
const { processInlineFeedback, formatCliOutput } = require('../scripts/cli-feedback');
const { toHistoryCandidate } = require('../scripts/claude-feedback-sync');
const { captureFeedbackRemote } = require('../scripts/remote-feedback-capture');
const { buildLessonExport } = require('../scripts/lesson-export');
const { sanitizeSyncRow, syncHostedFeedback } = require('../scripts/hosted-feedback-sync');
const { TOOLS } = require('../scripts/tool-registry');
const { scoreRelevance, retrieveRelevantLessons } = require('../scripts/lesson-retrieval');
const { rerankLessons } = require('../scripts/lesson-reranker');
const { attributeBoost, pragmaticHybridSearch } = require('../scripts/pragmatic-hybrid-search');
const { scorePromptLesson, selectPromptLessons, formatPromptReminder } = require('../scripts/prompt-lessons');
const { searchLessons: searchLessonsJsonl } = require('../scripts/lesson-search');
const autoPromote = require('../scripts/auto-promote-gates');
const selfImprove = require('../scripts/self-improve');
const gatesEngine = require('../scripts/gates-engine');
const readOnlyFastPath = require('../scripts/read-only-fast-path');
const sendGate = require('../scripts/send-gate');
const lessonToCheck = require('../scripts/lesson-to-check');
const { createApiServer, __test__: serverTest } = require('../src/api/server');

function makeTmpDir(prefix = 'tg-double-thumbs-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function readJsonl(filePath) {
  if (!fs.existsSync(filePath)) return [];
  return fs.readFileSync(filePath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function withEnv(overrides, fn) {
  const prev = {};
  for (const [k, v] of Object.entries(overrides)) {
    prev[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function withEnvAsync(overrides, fn) {
  const prev = {};
  for (const [k, v] of Object.entries(overrides)) {
    prev[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

// =========================================================================
// 1. Schema, Quality & History Distiller
// =========================================================================

// =========================================================================
// 3. CLI, Prompt Hook, Sync, Export & MCP Surfaces
// =========================================================================

test('CLI capture parses multi-word double-thumb positional phrases, --strength, bare captures, and rejects blank --strength=', () => {
  const feedbackDir = makeTmpDir('tg-cli-');
  const env = { ...process.env, HOME: freshUsageHome(), THUMBGATE_FEEDBACK_DIR: feedbackDir, THUMBGATE_SKIP_AUTO_PROMOTE: '1' };
  try {
    // 1. Bare 2-word emoji double thumb with --json (unpromoted, memoryId === null)
    const bareEmoji = JSON.parse(execFileSync(process.execPath, [CLI_PATH, 'capture', '👎', '👎', '--json'], { env: { ...env, HOME: freshUsageHome() }, encoding: 'utf8' }));
    assert.equal(bareEmoji.ok, true);
    assert.equal(bareEmoji.signal, 'down');
    assert.equal(bareEmoji.strength, 2);
    assert.equal(bareEmoji.memoryId, null);

    // 2. Bare 3-word "double thumbs down --json"
    const bareThree = JSON.parse(execFileSync(process.execPath, [CLI_PATH, 'capture', 'double', 'thumbs', 'down', '--json'], { env: { ...env, HOME: freshUsageHome() }, encoding: 'utf8' }));
    assert.equal(bareThree.ok, true);
    assert.equal(bareThree.strength, 2);
    assert.equal(bareThree.memoryId, null);

    // 3. Bare 4-word "a huge thumbs down --json"
    const bareFour = JSON.parse(execFileSync(process.execPath, [CLI_PATH, 'capture', 'a', 'huge', 'thumbs', 'down', '--json'], { env: { ...env, HOME: freshUsageHome() }, encoding: 'utf8' }));
    assert.equal(bareFour.ok, true);
    assert.equal(bareFour.strength, 2);
    assert.equal(bareFour.memoryId, null);

    // 4. Contextual 4-word phrase preserves exact context, whatWentWrong, whatToChange without re-reading "thumbs"/"down"
    const ctxDir = makeTmpDir('tg-cli-ctx-');
    const ctxEnv = { ...process.env, HOME: freshUsageHome(), THUMBGATE_FEEDBACK_DIR: ctxDir, THUMBGATE_SKIP_AUTO_PROMOTE: '1' };
    try {
      const fourWord = JSON.parse(execFileSync(
        process.execPath,
        [CLI_PATH, 'capture', 'a', 'huge', 'thumbs', 'down', 'Ran kubectl delete pod', '--what-went-wrong=Deleted prod pod', '--what-to-change=Use staging kubeconfig', '--json'],
        { env: { ...ctxEnv, HOME: freshUsageHome() }, encoding: 'utf8' },
      ));
      assert.equal(fourWord.ok, true);
      assert.equal(fourWord.strength, 2);
      const rows = readJsonl(path.join(ctxDir, 'feedback-log.jsonl'));
      const last = rows.at(-1);
      assert.equal(last.strength, 2);
      assert.equal(last.context, 'Ran kubectl delete pod');
      assert.equal(last.whatWentWrong, 'Deleted prod pod');
      assert.equal(last.whatToChange, 'Use staging kubeconfig');

      // 5. Quoted single-arg double thumb with trailing text
      const quoted = JSON.parse(execFileSync(
        process.execPath,
        [CLI_PATH, 'capture', '👎👎 skipped migration dry-run', '--json'],
        { env: { ...ctxEnv, HOME: freshUsageHome() }, encoding: 'utf8' },
      ));
      assert.equal(quoted.ok, true);
      assert.equal(quoted.strength, 2);

      // 6. Explicit --strength=2 in text mode shows Strength: 2 (double)
      const textOut = execFileSync(
        process.execPath,
        [CLI_PATH, 'capture', 'down', '--strength=2', '--context=Ran rm -rf dist', '--what-went-wrong=Wiped build cache', '--what-to-change=Use clean script'],
        { env: { ...ctxEnv, HOME: freshUsageHome() }, encoding: 'utf8' },
      );
      assert.match(textOut, /Strength\s*:\s*2 \(double\)/);

      // 7. Blank --strength= exits 1
      const bad = spawnSync(process.execPath, [CLI_PATH, 'capture', 'down', '--strength=', '--context=test'], { env: { ...ctxEnv, HOME: freshUsageHome() }, encoding: 'utf8' });
      assert.equal(bad.status, 1);
      assert.match(bad.stderr, /Invalid --strength/i);
    } finally {
      fs.rmSync(ctxDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(feedbackDir, { recursive: true, force: true });
  }
});

test('cli-feedback, claude-feedback-sync, remote-feedback-capture, lesson-export, and hosted-feedback-sync preserve strength and provenance', async () => {
  // cli-feedback
  const dir = makeTmpDir('tg-inline-');
  try {
    const res = withEnv({ THUMBGATE_FEEDBACK_DIR: dir, THUMBGATE_SKIP_AUTO_PROMOTE: '1' }, () => processInlineFeedback({
      signal: 'down',
      strength: 2,
      context: 'Skipped unit tests after refactoring parser',
      whatWentWrong: 'Did not run node --test',
      whatToChange: 'Always run covering test file',
      cwd: dir,
    }));
    assert.equal(res.feedbackResult.feedbackEvent.strength, 2);
    const formatted = formatCliOutput(res);
    assert.match(formatted, /👎👎 Double thumbs down recorded/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // claude-feedback-sync
  const candidate = toHistoryCandidate({
    display: 'double thumbs down: stopped checking lint before commit',
    timestamp: Date.now(),
    project: '/tmp/example',
  });
  assert.ok(candidate);
  assert.equal(candidate.signal, 'down');
  assert.equal(candidate.strength, 2);

  // remote-feedback-capture validates invalid strength BEFORE checking missing credentials
  const badRemote = await captureFeedbackRemote({ signal: 'down', strength: 3, context: 'test', env: {} });
  assert.equal(badRemote.ok, false);
  assert.equal(badRemote.error, 'invalid_strength');

  const badRemoteBlank = await captureFeedbackRemote({ signal: 'down', strength: '', context: 'test', env: {} });
  assert.equal(badRemoteBlank.ok, false);
  assert.equal(badRemoteBlank.error, 'invalid_strength');

  let capturedBody = null;
  const okRemote = await captureFeedbackRemote({
    signal: 'down',
    strength: '2',
    context: 'Force pushed staging',
    env: { THUMBGATE_API_URL: 'https://thumbgate.test', THUMBGATE_API_KEY: 'test-key' },
    fetchImpl: async (_url, init) => {
      capturedBody = JSON.parse(init.body);
      return { ok: true, status: 200, text: async () => JSON.stringify({ accepted: true }) };
    },
  });
  assert.equal(okRemote.ok, true);
  assert.equal(capturedBody.strength, 2);

  // CLI wrapper forwards --strength=3 -> fails with invalid_strength
  const cliBad = spawnSync(process.execPath, [REMOTE_CAPTURE_PATH, '--signal=down', '--strength=3', '--context=foo'], { encoding: 'utf8' });
  assert.notEqual(cliBad.status, 0);
  assert.match(`${cliBad.stdout}${cliBad.stderr}`, /invalid_strength/i);

  // lesson-export includes strength, reviewOrigin, actor
  const exportDir = makeTmpDir('tg-export-');
  try {
    fs.writeFileSync(path.join(exportDir, 'memory-log.jsonl'), `${JSON.stringify({
      id: 'mem_exp_1',
      signal: 'negative',
      strength: 2,
      reviewOrigin: 'human',
      actor: 'human',
      title: 'Do not force push',
      content: 'Never force push main',
      tags: ['git'],
      timestamp: new Date().toISOString(),
    })}\n`);
    const exported = buildLessonExport({ feedbackDir: exportDir });
    assert.equal(exported.lessons[0].strength, 2);
    assert.equal(exported.lessons[0].reviewOrigin, 'human');
    assert.equal(exported.lessons[0].actor, 'human');
  } finally {
    fs.rmSync(exportDir, { recursive: true, force: true });
  }

  // hosted-feedback-sync sanitizeSyncRow preserves strength on both feedback & lesson
  const iso = new Date().toISOString();
  const sFb = sanitizeSyncRow('feedback', { id: 'fb_1', signal: 'negative', strength: 2, context: 'ctx', timestamp: iso });
  assert.equal(sFb.strength, 2);
  const sLes = sanitizeSyncRow('lesson', { id: 'mem_1', signal: 'negative', strength: 2, title: 'T', content: 'C', timestamp: iso });
  assert.equal(sLes.strength, 2);

  // hosted-feedback-sync pull enforces normalized actor-based reviewOrigin defense-in-depth
  const syncDir = makeTmpDir('tg-sync-pull-');
  const seenCalls = [];
  try {
    const pulled = await syncHostedFeedback({
      baseUrl: 'https://hosted.test',
      apiKey: 'fake-key',
      feedbackDir: syncDir,
      cwd: syncDir,
      localProject: { projectKey: 'prj_local', projectName: 'Local' },
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          bundle: {
            lessons: [
              { id: 'fb_spoof_agent', signal: 'negative', strength: 2, actor: ' Agent ', reviewOrigin: 'human', context: 'Agent spoofed human origin', timestamp: '2026-12-26T01:00:00Z' },
              { id: 'fb_spoof_relayed', signal: 'negative', strength: 2, actor: 'relayed', reviewOrigin: 'human', context: 'Relayed spoofed human origin', timestamp: '2026-12-26T02:00:00Z' },
              { id: 'fb_real_human', signal: 'negative', strength: 2, actor: 'human', reviewOrigin: 'human', context: 'Genuine human double thumb', timestamp: '2026-12-26T03:00:00Z' },
            ],
          },
        }),
      }),
      captureImpl: (params) => {
        seenCalls.push(params);
        return { accepted: true };
      },
    });
    assert.equal(pulled.ok, true);
    assert.equal(seenCalls.length, 3);
    assert.equal(seenCalls[0].strength, 2);
    assert.equal(seenCalls[0].reviewOrigin, 'automated');
    assert.equal(seenCalls[1].strength, 2);
    assert.equal(seenCalls[1].reviewOrigin, 'agent_relayed');
    assert.equal(seenCalls[2].strength, 2);
    assert.equal(seenCalls[2].reviewOrigin, 'human');
  } finally {
    fs.rmSync(syncDir, { recursive: true, force: true });
  }
});

test('MCP tool-registry and server-stdio capture_feedback expose and persist strength', async () => {
  for (const name of ['capture_feedback', 'capture_memory_feedback']) {
    const tool = TOOLS.find((t) => t.name === name);
    assert.ok(tool, `${name} should exist in tool registry`);
    assert.equal(tool.inputSchema.properties.strength.type, 'integer');
    assert.deepEqual(tool.inputSchema.properties.strength.enum, [1, 2]);
  }

  const { callTool } = require('../adapters/mcp/server-stdio');
  const mcpDir = makeTmpDir('tg-mcp-strength-');
  await withEnvAsync({ THUMBGATE_FEEDBACK_DIR: mcpDir, THUMBGATE_SKIP_AUTO_PROMOTE: '1' }, async () => {
    try {
      const res = await callTool('capture_feedback', {
        signal: 'down',
        strength: 2,
        context: 'Agent skipped smoke test before deploy',
        whatWentWrong: 'Smoke test not executed',
        whatToChange: 'Run smoke test before deploying',
      });
      assert.ok(res && !res.isError);
      const rows = readJsonl(path.join(mcpDir, 'feedback-log.jsonl'));
      assert.equal(rows.at(-1).strength, 2);
      const mems = readJsonl(path.join(mcpDir, 'memory-log.jsonl'));
      assert.equal(mems.at(-1).strength, 2);
    } finally {
      fs.rmSync(mcpDir, { recursive: true, force: true });
    }
  });
});

// =========================================================================
// 4. Server Enterprise Chat & HTTP API (/v1/feedback/capture, /feedback/quick)
// =========================================================================

test('server classifyEnterpriseChatTopic and detectFeedbackSignalFromPrompt handle emoji, emphasis, conflicts, and count queries', () => {
  assert.equal(serverTest.classifyEnterpriseChatTopic('show me 👎👎 from this week'), 'feedback');
  assert.equal(serverTest.classifyEnterpriseChatTopic('show me 👍👍 wins'), 'feedback');

  assert.deepEqual(serverTest.detectFeedbackSignalFromPrompt('double thumbs down'), { signal: 'negative', strength: 2 });
  assert.deepEqual(serverTest.detectFeedbackSignalFromPrompt('👎👎'), { signal: 'negative', strength: 2 });
  assert.deepEqual(serverTest.detectFeedbackSignalFromPrompt('👍👍'), { signal: 'positive', strength: 2 });
  assert.deepEqual(serverTest.detectFeedbackSignalFromPrompt('thumbs down: show me double thumbs down'), { signal: 'negative', strength: 2 });
  assert.deepEqual(serverTest.detectFeedbackSignalFromPrompt('show me 2x mistakes today'), { signal: 'negative', strength: 2 });
  assert.deepEqual(serverTest.detectFeedbackSignalFromPrompt('show me huge negative feedback'), { signal: 'negative', strength: 2 });

  // Count queries MUST stay strength: 1
  assert.deepEqual(serverTest.detectFeedbackSignalFromPrompt('show me 2 mistakes today'), { signal: 'negative', strength: 1 });
  assert.deepEqual(serverTest.detectFeedbackSignalFromPrompt('list two mistakes from this week'), { signal: 'negative', strength: 1 });

  // Mixed polarity & Step-2 conflicts return null
  assert.equal(serverTest.detectFeedbackSignalFromPrompt('thumbs down and thumbs up'), null);
  assert.equal(serverTest.detectFeedbackSignalFromPrompt('👎 and 👍'), null);
  assert.equal(serverTest.detectFeedbackSignalFromPrompt('perfect! show me my recent mistakes'), null);
  assert.equal(serverTest.detectFeedbackSignalFromPrompt('show me double feedback today'), null);
});

test('HTTP API /v1/feedback/capture and /feedback/quick validate and persist strength', async () => {
  resetUsageCounter();
  const feedbackDir = makeTmpDir('tg-api-strength-');
  const apiKey = 'test-double-thumbs-key';
  const auth = { Authorization: `Bearer ${apiKey}` };
  let server;
  await withEnvAsync({
    THUMBGATE_FEEDBACK_DIR: feedbackDir,
    THUMBGATE_API_KEY: apiKey,
    THUMBGATE_SKIP_AUTO_PROMOTE: '1',
  }, async () => {
    try {
      server = createApiServer();
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const base = `http://127.0.0.1:${server.address().port}`;

      // POST /v1/feedback/capture valid strength 2
      resetUsageCounter();
      const okCap = await fetch(`${base}/v1/feedback/capture`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          signal: 'down',
          strength: 2,
          context: 'Deployed without verifying health endpoint',
          whatWentWrong: 'Health check skipped',
          whatToChange: 'Always curl /health after deploy',
        }),
      });
      assert.equal(okCap.status, 200);
      const okData = await okCap.json();
      assert.equal(okData.accepted, true);
      assert.equal(okData.feedbackEvent.strength, 2);

      // POST /v1/feedback/capture invalid strength -> 422
      resetUsageCounter();
      const badCap = await fetch(`${base}/v1/feedback/capture`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ signal: 'down', strength: 3, context: 'bad strength' }),
      });
      assert.equal(badCap.status, 422);

      resetUsageCounter();
      const blankCap = await fetch(`${base}/v1/feedback/capture`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ signal: 'down', strength: '', context: 'blank strength' }),
      });
      assert.equal(blankCap.status, 422);

      // HEAD /feedback/quick with invalid strength -> 400 with empty body
      resetUsageCounter();
      const headBad = await fetch(`${base}/feedback/quick?signal=down&strength=3`, { method: 'HEAD' });
      assert.equal(headBad.status, 400);
      assert.equal(await headBad.text(), '');

      // GET /feedback/quick?signal=down&strength=2 preserves strength=2 in form action
      resetUsageCounter();
      const getOk = await fetch(`${base}/feedback/quick?signal=down&strength=2`, { headers: auth });
      assert.equal(getOk.status, 200);
      const getHtml = await getOk.text();
      assert.match(getHtml, /action="\/feedback\/quick\?signal=down&amp;strength=2"|action="\/feedback\/quick\?signal=down&strength=2"/);

      // GET /feedback/quick?signal=down&strength= -> 400
      resetUsageCounter();
      const getBlank = await fetch(`${base}/feedback/quick?signal=down&strength=`, { headers: auth });
      assert.equal(getBlank.status, 400);

      // Unauthenticated POST /feedback/quick returns 401 BEFORE reading/validating body
      resetUsageCounter();
      const unauthPost = await fetch(`${base}/feedback/quick?signal=down&strength=99`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{invalid-json',
      });
      assert.equal(unauthPost.status, 401);

      // Authenticated POST /feedback/quick rejects explicit body {"strength": ""} and {"strength": null} with 400
      resetUsageCounter();
      const postBlankBody = await fetch(`${base}/feedback/quick?signal=down&strength=2`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ strength: '' }),
      });
      assert.equal(postBlankBody.status, 400);

      resetUsageCounter();
      const postNullBody = await fetch(`${base}/feedback/quick?signal=down&strength=2`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ strength: null }),
      });
      assert.equal(postNullBody.status, 400);

      // Authenticated POST /feedback/quick?signal=down&strength=2 persists strength: 2
      resetUsageCounter();
      const postOk = await fetch(`${base}/feedback/quick?signal=down&strength=2`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8' },
        body: 'strength=2',
      });
      assert.equal(postOk.status, 200);
      const rows = readJsonl(path.join(feedbackDir, 'feedback-log.jsonl'));
      assert.equal(rows.at(-1).strength, 2);
    } finally {
      if (server) await new Promise((resolve) => server.close(resolve));
      fs.rmSync(feedbackDir, { recursive: true, force: true });
    }
  });
});

