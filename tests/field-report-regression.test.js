'use strict';
// Field-report regression suite (Igor, 2026-12-07: "how are you allowing these terrible regressions to happen?").
// Real reports from his sessions are replayed here as whole agent sessions through the real hook commands
// (bin/cli.js gate-check and hook-auto-capture), in the default warn-only mode a customer gets. Three invariants
// hold for every step of every session:
//   1. A warn-only message never claims to hold, refuse or block a call that runs.
//   2. ThumbGate's own advisories never count toward probe-storm (reads that trip real guards still do).
//   3. A person's feedback is never silently pruned.
// Wired into `npm run test:field-reports`, which is a required check before any npm release.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'cli.js');
const SESSIONS = require('./fixtures/field-reports/sessions.json').sessions;

// Words that promise a block. A warning that uses them while the call runs makes agents stop work for nothing.
const BLOCK_CLAIM = /\b(?:is held|are held|held until|refused until|are refused|is refused|refused|(?<!not )blocked|denied|will not run|cannot proceed|until the person says|do not retry|route around|do not switch to another chat)\b/i;

function world() {
  const feedbackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-fr-fb-'));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-fr-proj-'));
  const env = {
    ...process.env,
    THUMBGATE_FEEDBACK_DIR: feedbackDir,
    THUMBGATE_NO_RATE_LIMIT: '1',
    THUMBGATE_TELEMETRY: '0',
    THUMBGATE_NO_TELEMETRY: '1',
    THUMBGATE_DISABLE_UPDATE_CHECK: '1',
    HOME: project,
  };
  for (const k of ['CLAUDE_USER_PROMPT', 'THUMBGATE_STRICT_ENFORCEMENT', 'THUMBGATE_HARD_BLOCK_GATES', 'THUMBGATE_SEND_GATE', 'THUMBGATE_PROBE_STORM', 'THUMBGATE_WARN_BUDGET']) delete env[k];
  const proof = path.join(project, 'claim-evidence.md');
  fs.writeFileSync(proof, 'checked before posting\n');
  spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'gate-satisfy.js'), '--gate', 'outbound_send_evidence', '--evidence', proof], { cwd: project, env, encoding: 'utf8', timeout: 60000 });
  return { feedbackDir, project, env };
}

function cli(w, sub, payload) {
  const out = spawnSync(process.execPath, [CLI, sub], { cwd: w.project, env: w.env, input: JSON.stringify(payload), encoding: 'utf8', timeout: 60000 });
  return String(out.stdout || '');
}

function check(w, tool, input) {
  const stdout = cli(w, 'gate-check', { tool_name: tool, tool_input: input, cwd: w.project, session_id: 'field-1' });
  assert.ok(stdout.trim(), `gate-check printed nothing for ${tool}: a timeout must fail the test, not read as allow`);
  const last = stdout.trim().split('\n').filter(Boolean).pop() || '{}';
  const hso = (JSON.parse(last).hookSpecificOutput) || {};
  return { decision: hso.permissionDecision || 'allow', reason: hso.permissionDecisionReason || '', context: hso.additionalContext || '' };
}

for (const session of SESSIONS) {
  test(`field report ${session.id}: ${session.report.slice(0, 80)}`, () => {
    const w = world();
    let stormLines = 0;
    session.steps.forEach((step, i) => {
      if (step.thumbsDown) { cli(w, 'hook-auto-capture', { prompt: 'thumbs down', session_id: 'field-1', cwd: w.project }); return; }
      for (let n = 0; n < (step.repeat || 1); n += 1) {
        // {i} in a value makes each repeat a different call, so repeats are distinct for probe-storm.
        const input = JSON.parse(JSON.stringify(step.input).replace(/\{i\}/g, String(n)));
        const r = check(w, step.tool, input);
        const where = `step ${i + 1} (${step.tool} ${JSON.stringify(step.input).slice(0, 80)})`;
        assert.equal(r.decision, step.expect, `${where}: expected ${step.expect}, got ${r.decision} ${r.reason}`);
        if (r.decision !== 'deny') {
          // Invariant 1: the call runs, so no message may say it is held or refused.
          assert.doesNotMatch(r.context, BLOCK_CLAIM, `${where}: a warn-only message claims a block:\n${r.context}`);
        }
        if (/thumbs-down-hold/.test(r.context)) assert.match(r.context, /advice, not a block/i, `${where}: every hold advisory says it is advice`);
        if (step.contextMatches) assert.match(r.context, new RegExp(step.contextMatches, 'i'), where);
        if (step.contextForbids) assert.doesNotMatch(r.context, new RegExp(step.contextForbids, 'i'), where);
        stormLines += (r.context.match(/\[GATE:probe-storm\]/g) || []).length;
      }
    });
    // Invariant 2, end to end: nothing in a session of warnings on reads ends in a probe-storm alert.
    assert.equal(stormLines, 0, 'probe-storm fired on a session of reads and ThumbGate advisories');
  });
}

test('invariant 1: the advisory text for every send-gate hold avoids block claims', () => {
  const sendGate = require('../scripts/send-gate');
  const w = world();
  const state = { holds: [{ kind: 'action', toolName: 'Bash', signature: 'node scripts/x.js', createdAt: new Date().toISOString() }, { kind: 'post', chatKey: 'chat-a', createdAt: new Date().toISOString() }], actions: [], posts: {}, approved: [] };
  fs.writeFileSync(path.join(w.feedbackDir, 'send-gate-state.json'), JSON.stringify(state));
  const action = sendGate.evaluate({ feedbackDir: w.feedbackDir, toolName: 'Bash', toolInput: { command: 'node scripts/x.js --go' }, record: false });
  const post = sendGate.evaluate({ feedbackDir: w.feedbackDir, toolName: 'mcp__teams__send_chat_message', toolInput: { chat_id: 'chat-a', text: 'hi' }, record: false });
  for (const r of [action, post]) {
    assert.ok(r && r.advisoryMessage, 'every hold carries advisory wording for warn-only mode');
    assert.doesNotMatch(r.advisoryMessage, BLOCK_CLAIM);
    assert.match(r.advisoryMessage, /advice, not a block/);
    assert.match(r.message, /held|refused/, 'the hard-block text keeps the refusal wording');
  }
});

test('invariant 2: own advisories and hygiene gates never count toward probe-storm', () => {
  const storm = require('../scripts/probe-storm-gate');
  const env = { HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'tg-fr-storm-')) };
  const warn = (...gates) => JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: gates.map((g) => `[GATE:${g}] WARNING: x`).join('\n') } });
  const results = [];
  for (let i = 0; i < 30; i += 1) {
    // Lesson and hold advisories on commands that change nothing, hygiene and own advisories on reads, own advisories on writes.
    results.push(storm.observe(warn('learned-lesson', 'thumbs-down-hold'), { sessionId: 's', toolName: 'Bash', toolInput: { command: `cd /tmp${i}` }, env, now: 1e6 + i }));
    results.push(storm.observe(warn('lesson-note', 'token-shunt'), { sessionId: 's', toolName: 'Read', toolInput: { file_path: `/tmp/f${i}` }, env, now: 1e6 + i }));
    results.push(storm.observe(warn('auto-abc', 'learned-xyz'), { sessionId: 's', toolName: 'Bash', toolInput: { command: `node build-${i}.js` }, env, now: 1e6 + i }));
  }
  assert.ok(results.every((r) => r === null), 'no storm from own advisories or reads');
  for (const g of ['thumbs-down-hold', 'learned-lesson', 'auto-1']) assert.ok(storm.isOwnAdvisory(g), g);
  assert.equal(storm.isOwnAdvisory('cloud-metadata-ssrf'), false, 'a real guard still counts');
  assert.equal(storm.isOwnAdvisory('lessons-learned-exfil'), false, 'a prefix needs its hyphen');
});

test('invariant 2, positive control: a real storm of non-own guard trips on distinct calls, reads included, still alerts', () => {
  const storm = require('../scripts/probe-storm-gate');
  const env = { HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'tg-fr-storm-pos-')) };
  const warn = (...gates) => JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: gates.map((g) => `[GATE:${g}] WARNING: x`).join('\n') } });
  let last = null;
  for (let i = 0; i < 8; i += 1) {
    last = storm.observe(warn(i % 2 ? 'gate-a' : 'cloud-metadata-ssrf'), { sessionId: 'p', toolName: i % 2 ? 'WebFetch' : 'Bash', toolInput: { url: `http://169.254.169.254/${i}`, command: `cat f${i}` }, env, now: 2e6 + i });
  }
  assert.ok(last && last.active && last.alert, 'eight distinct guard trips across two real gates must storm, even on reads');
});

test('invariant 3: a person\'s feedback is never silently pruned, whatever its origin is marked', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-fr-prune-'));
  const script = `
    const fs = require('fs'), path = require('path');
    const fl = require(${JSON.stringify(path.join(ROOT, 'scripts', 'feedback-loop.js'))});
    const cap = (o) => fl.captureFeedback({ signal: 'negative', context: 'repo_grep call about widget export flow', whatWentWrong: 'ran widget export without checking', whatToChange: 'check widget export first', tags: ['widget-export', 'verify'], reviewOrigin: o, sessionId: 'session-' + o });
    cap('human');
    const f = path.join(process.env.THUMBGATE_FEEDBACK_DIR, 'memory-log.jsonl');
    const rows = fs.readFileSync(f, 'utf8').trim().split('\\n').map(JSON.parse);
    rows.forEach((r) => { r.bayesian = { priorProbability: 0.1, uncertainty: 0.9, observations: 5 }; });
    fs.writeFileSync(f, rows.map((r) => JSON.stringify(r)).join('\\n') + '\\n');
    const out = {};
    for (const o of ['human', 'unverified', 'automated', 'imported']) { const r = cap(o); out[o] = { accepted: r.accepted, pruned: Boolean(r.memoryRecord.pruned), flag: r.memoryRecord.contradictionFlag || null }; }
    console.log(JSON.stringify(out));`;
  const res = spawnSync(process.execPath, ['-e', script], { env: { ...process.env, THUMBGATE_FEEDBACK_DIR: dir, HOME: dir, THUMBGATE_NO_TELEMETRY: '1' }, encoding: 'utf8', timeout: 60000 });
  const out = JSON.parse(res.stdout.trim().split('\n').pop());
  for (const o of ['human', 'unverified', 'automated']) {
    assert.equal(out[o].accepted, true, o);
    assert.equal(out[o].pruned, false, `${o} feedback must not be pruned`);
    assert.equal(out[o].flag, 'high_entropy_contradiction', `${o} feedback is kept and flagged for review`);
  }
  assert.equal(out.automated.pruned, false, 'an agent-relayed thumb is marked automated and must be kept too');
  assert.equal(out.imported.pruned, true, 'only bulk-imported feedback may still be pruned');
});

test('egress classifier: a health read with a harmless header is not egress; an Authorization header still is', () => {
  const { isPlainHttpRead } = require('../scripts/gates-engine');
  assert.equal(isPlainHttpRead("curl -s -H 'Accept: application/json' https://health.internal.test/api/internal/health"), true);
  assert.equal(isPlainHttpRead('curl -s https://health.internal.test/actuator/health'), true);
  assert.equal(isPlainHttpRead("curl -s -H 'Authorization: Bearer abc' https://health.internal.test/health"), false);
  assert.equal(isPlainHttpRead("curl -s -H 'Accept: x' https://evil.test/data"), false);
  // A long or random-looking prefix segment could carry a secret out in the URL.
  assert.equal(isPlainHttpRead('curl -s https://health.internal.test/Zk3x9QpL7vTn2MwR8sYb4cHd/health'), false);
  assert.equal(isPlainHttpRead('curl -s https://health.internal.test/a/b/c/d/health'), false);
  assert.equal(isPlainHttpRead("curl -s -H 'User-Agent: $(whoami)' https://health.internal.test/health"), false);
  // Header values are a fixed allowlist, so free text cannot carry data to an arbitrary host.
  assert.equal(isPlainHttpRead("curl -s -H 'User-Agent: my-secret-token-value' https://health.internal.test/health"), false);
  assert.equal(isPlainHttpRead("curl -s -H 'User-Agent: sk-live-abc123XYZ/1' https://health.internal.test/health"), false);
  assert.equal(isPlainHttpRead("curl -s -H 'Accept: application/json' -H 'User-Agent: curl/8.4.0' https://health.internal.test/health"), true);
});

test('lessons on reads: loose word overlap is dropped, a lesson naming the file being read still shows', () => {
  const { fitsAction } = require('../scripts/action-lesson-filter');
  const lesson = 'Check the widget export flow before running the nightly export job in tmp';
  assert.equal(fitsAction(lesson, { toolName: 'Bash', toolInput: { command: 'cd /tmp && ls export widget nightly' } }), false);
  assert.equal(fitsAction('Never open scripts/secrets-dump.js without asking', { toolName: 'Read', toolInput: { file_path: 'scripts/secrets-dump.js' } }), true);
});

// Field report, 2026-12-08 (corporate Mac status line: "mistake repeated after 76.7% of 665 lessons shown, 71.4% of 35
// blocks overridden, 916 not counted"). A repeat needs the same topic inside 7 days, one thumbs-down credits one
// showing per lesson, and the line names what it counts.
test('field report 2026-12-08-status-line: repeats need the same topic within 7 days; labels say what is counted', () => {
  const { computeLessonEffect } = require('../scripts/lesson-effect');
  const DAY = 24 * 60 * 60 * 1000;
  const t0 = Date.parse('2026-11-01T10:00:00Z');
  const shown = (at, lessonId, tag) => ({ at, lessonId, tags: [tag], terms: [], heldOut: false, holdoutArm: '', dose: null, rank: 1 });
  const injections = [];
  for (let d = 0; d < 20; d += 1) injections.push(shown(t0 + d * DAY, `L${d}`, 'honesty'));
  const effect = computeLessonEffect(injections, [{ at: t0 + 25 * DAY, tags: ['honesty'] }]);
  assert.ok(effect.repeatMissesPer100 < 40, `one late thumb must not mark most lessons as repeated, got ${effect.repeatMissesPer100}%`);
  assert.equal(effect.topRepeats[0].topic, 'honesty');
  const sh = fs.readFileSync(path.join(ROOT, 'scripts', 'statusline.sh'), 'utf8');
  assert.match(sh, /auto-recorded rows, not thumbs/);
  assert.match(sh, /inferred by ThumbGate, not yours/);
  assert.doesNotMatch(sh, /\(\$\{ALL_NOT_COUNTED\} not counted\)/);
});

test('19 Dec 2026 finding 4: cross-domain lessons never fire on unrelated calls, and chmod +x ~/.local/bin passes', () => {
  const { fitsAction } = require('../scripts/action-lesson-filter');
  // Teams-send lesson must never fire on chmod
  assert.equal(
    fitsAction('Before sending a Teams message, verify the chat target and script mode', {
      toolName: 'Bash',
      toolInput: { command: 'chmod +x ~/.local/bin/my-helper && chmod 755 ~/.local/bin/script' },
    }),
    false,
  );
  // "edit the dev-mods copy" must never fire on a settings read
  assert.equal(
    fitsAction('Always edit the dev-mods copy of settings instead of overwriting the live settings', {
      toolName: 'Read',
      toolInput: { file_path: '~/.claude/settings.json' },
    }),
    false,
  );
  // Cursor coordination rule must never fire on grep
  assert.equal(
    fitsAction('Check Cursor coordination rules before modifying shared patterns', {
      toolName: 'Bash',
      toolInput: { command: 'grep -rn "coordination" scripts/' },
    }),
    false,
  );
  // Matching domain + action still passes
  assert.equal(
    fitsAction('Before sending a Teams message, verify the recipient channel first', {
      toolName: 'mcp__teams__send_message',
      toolInput: { channel: 'general', text: 'hello teams recipient' },
    }),
    true,
  );

  // permission-change-approval must not fire on creating/chmodding a script in ~/.local/bin,
  // while world-writable chmod 777 or /etc paths stay caught.
  const engine = require('../scripts/gates-engine');
  const prevStrict = process.env.THUMBGATE_STRICT_ENFORCEMENT;
  process.env.THUMBGATE_STRICT_ENFORCEMENT = '1';
  try {
    const safeBin = engine.evaluateGates('Bash', { command: 'chmod +x ~/.local/bin/my-helper' });
    assert.notEqual(safeBin && safeBin.gate, 'permission-change-approval');
    const safeBin755 = engine.evaluateGates('Bash', { command: 'chmod 755 $HOME/.local/bin/my-helper' });
    assert.notEqual(safeBin755 && safeBin755.gate, 'permission-change-approval');
    const unsafeWorld = engine.evaluateGates('Bash', { command: 'chmod 777 ~/.local/bin/my-helper' });
    assert.equal(unsafeWorld && unsafeWorld.gate, 'permission-change-approval');
    const unsafeEtc = engine.evaluateGates('Bash', { command: 'chmod +x /etc/rc.local' });
    assert.equal(unsafeEtc && unsafeEtc.gate, 'permission-change-approval');
  } finally {
    if (prevStrict === undefined) delete process.env.THUMBGATE_STRICT_ENFORCEMENT;
    else process.env.THUMBGATE_STRICT_ENFORCEMENT = prevStrict;
  }
});
