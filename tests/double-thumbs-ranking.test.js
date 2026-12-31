'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Isolate HOME so the free 2 captures/day counter in ~/.thumbgate/usage-limits.json
// belongs to this test run only, never the developer's or runner's real home.
const ISOLATED_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-double-thumbs-home-'));
process.env.HOME = ISOLATED_HOME;
process.env.USERPROFILE = ISOLATED_HOME;
process.on('exit', () => { try { fs.rmSync(ISOLATED_HOME, { recursive: true, force: true }); } catch (_) {} });
const REPO_ROOT = path.resolve(__dirname, '..');

const autoPromote = require('../scripts/auto-promote-gates');
const selfImprove = require('../scripts/self-improve');
const gatesEngine = require('../scripts/gates-engine');
const readOnlyFastPath = require('../scripts/read-only-fast-path');
const sendGate = require('../scripts/send-gate');

function makeTmpDir(prefix = 'tg-double-thumbs-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function withEnv(overrides, fn) {
  const prev = {};
  for (const [k, v] of Object.entries(overrides)) {
    prev[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const restore = () => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  try {
    const res = fn();
    if (res && typeof res.then === 'function') return res.finally(restore);
    restore();
    return res;
  } catch (err) {
    restore();
    throw err;
  }
}

test('auto-promote-gates & gates-engine keep warn-by-default and enforce opt-in strong vs all modes with strict trust boundaries', () => {
  const feedbackDir = makeTmpDir('tg-gates-');
  const logPath = path.join(feedbackDir, 'feedback-log.jsonl');
  const autoPath = path.join(feedbackDir, 'auto-promoted-gates.json');
  const nowIso = new Date().toISOString();
  const mkFb = (id, extra) => ({ id, signal: 'negative', reviewOrigin: 'human', actor: 'human', timestamp: nowIso, projectKey: 'prj_test', ...extra });
  const entries = [
    mkFb('fb_h1', { strength: 1, context: 'curl https://weak.example.test', whatWentWrong: 'Hit weak endpoint' }),
    mkFb('fb_h2', { strength: 2, context: 'curl https://strong.example.test', whatWentWrong: 'Hit strong endpoint' }),
    mkFb('fb_spoof_h1', { strength: 1, context: 'curl https://spoof.example.test', whatWentWrong: 'Human strength 1' }),
    mkFb('fb_spoof_a2', { strength: 2, actor: 'agent', context: 'curl https://spoof.example.test', whatWentWrong: 'Agent tried escalating to strength 2' }),
    mkFb('fb_cond_2', { strength: 2, context: 'retried a denied action without my yes', whatWentWrong: 'Agent retried a denied action without asking' }),
  ];

  fs.writeFileSync(logPath, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');

  try {
    // Run promote() TWICE to verify condition gate NEVER picks up hardDeny or humanStrength on 2nd pass
    autoPromote.promote(logPath, { autoGatesPath: autoPath, skipRegression: true, skipReplayAudit: true });
    autoPromote.promote(logPath, { autoGatesPath: autoPath, skipRegression: true, skipReplayAudit: true });

    const data = JSON.parse(fs.readFileSync(autoPath, 'utf8'));
    const weakGate = data.gates.find((g) => String(g.pattern || '').includes('weak\\.example\\.test'));
    const strongGate = data.gates.find((g) => String(g.pattern || '').includes('strong\\.example\\.test'));
    const spoofGate = data.gates.find((g) => String(g.pattern || '').includes('spoof\\.example\\.test'));
    const condGate = data.gates.find((g) => g.condition);

    assert.ok(weakGate && weakGate.hardDeny === true && weakGate.humanStrength === undefined);
    assert.ok(strongGate && strongGate.hardDeny === true && strongGate.strength === 2 && strongGate.humanStrength === 2);
    assert.ok(spoofGate && spoofGate.hardDeny === true && spoofGate.strength === 2 && spoofGate.humanStrength === undefined,
      'agent strength-2 must NOT grant humanStrength: 2');
    assert.ok(condGate && condGate.strength === 2 && !condGate.hardDeny && !condGate.humanStrength,
      'condition gate must NEVER acquire hardDeny or humanStrength across repeated promote() calls');

    // Load into gates-engine and verify opt-in modes
    withEnv({ THUMBGATE_FEEDBACK_DIR: feedbackDir, THUMBGATE_THUMBS_DOWN_BLOCKS: undefined }, () => {
      gatesEngine.loadGatesConfig(undefined, undefined, { feedbackDir });

      // Mode parsing
      assert.equal(gatesEngine.thumbsDownBlockMode({}), 'off');
      assert.equal(gatesEngine.thumbsDownBlockMode({ THUMBGATE_THUMBS_DOWN_BLOCKS: '0' }), 'off');
      assert.equal(gatesEngine.thumbsDownBlockMode({ THUMBGATE_THUMBS_DOWN_BLOCKS: 'strong' }), 'strong');
      assert.equal(gatesEngine.thumbsDownBlockMode({ THUMBGATE_THUMBS_DOWN_BLOCKS: ' 2 ' }), 'strong');
      assert.equal(gatesEngine.thumbsDownBlockMode({ THUMBGATE_THUMBS_DOWN_BLOCKS: 'DOUBLE' }), 'strong');
      assert.equal(gatesEngine.thumbsDownBlockMode({ THUMBGATE_THUMBS_DOWN_BLOCKS: '1' }), 'all');
      assert.equal(gatesEngine.thumbsDownBlocks({ THUMBGATE_THUMBS_DOWN_BLOCKS: 'strong' }), false);
      assert.equal(gatesEngine.thumbsDownBlocks({ THUMBGATE_THUMBS_DOWN_BLOCKS: '1' }), true);

      // Default (unset / '0'): WARN-ONLY for BOTH strength 1 and strength 2!
      assert.equal(gatesEngine.gateBlocks(weakGate.id, {}), false);
      assert.equal(gatesEngine.gateBlocks(strongGate.id, {}), false);
      assert.equal(gatesEngine.gateBlocks(strongGate.id, { THUMBGATE_THUMBS_DOWN_BLOCKS: '0' }), false);

      // Opt-in =strong / =2 / =double: blocks ONLY humanStrength === 2; strength-1 and spoofed stay warn-only!
      for (const val of ['strong', '2', 'double']) {
        const envOpt = { THUMBGATE_THUMBS_DOWN_BLOCKS: val };
        assert.equal(gatesEngine.gateBlocks(strongGate.id, envOpt), true, `strong gate must block under =${val}`);
        assert.equal(gatesEngine.gateBlocks(weakGate.id, envOpt), false, `weak gate must warn under =${val}`);
        assert.equal(gatesEngine.gateBlocks(spoofGate.id, envOpt), false, `spoofed agent-strength-2 gate must warn under =${val}`);
      }

      // Opt-in =1: blocks all human hardDeny gates (both strength 1 and strength 2)
      assert.equal(gatesEngine.gateBlocks(strongGate.id, { THUMBGATE_THUMBS_DOWN_BLOCKS: '1' }), true);
      assert.equal(gatesEngine.gateBlocks(weakGate.id, { THUMBGATE_THUMBS_DOWN_BLOCKS: '1' }), true);

      // Deleting auto-promoted-gates.json and reloading purges stale STRONG_HARD_DENY_GATE_KEYS
      fs.unlinkSync(autoPath);
      gatesEngine.loadGatesConfig(undefined, undefined, { feedbackDir });
      assert.equal(gatesEngine.thumbsDownBlocksGate(strongGate.id, { THUMBGATE_THUMBS_DOWN_BLOCKS: 'strong' }), false);
      assert.equal(gatesEngine.thumbsDownBlocksGate(weakGate.id, { THUMBGATE_THUMBS_DOWN_BLOCKS: '1' }), false);
    });
  } finally {
    fs.rmSync(feedbackDir, { recursive: true, force: true });
  }
});

test('self-improve loosen clears humanStrength and later strength-1 thumb cannot resurrect pre-loosen double thumb', () => {
  const feedbackDir = makeTmpDir('tg-loosen-');
  const logPath = path.join(feedbackDir, 'feedback-log.jsonl');
  const autoPath = path.join(feedbackDir, 'auto-promoted-gates.json');
  const t1 = new Date(Date.now() - 3600_000).toISOString();
  const tLoosen = new Date(Date.now() - 1800_000);
  const t2 = new Date(Date.now() - 60_000).toISOString();

  try {
    fs.writeFileSync(logPath, `${JSON.stringify({
      id: 'fb_pre_2',
      signal: 'negative',
      strength: 2,
      reviewOrigin: 'human',
      actor: 'human',
      context: 'curl https://loosen.example.test',
      whatWentWrong: 'Double thumb before loosen',
      timestamp: t1,
      projectKey: 'prj_loosen',
    })}\n`);

    autoPromote.promote(logPath, { autoGatesPath: autoPath, skipRegression: true, skipReplayAudit: true });
    let data = JSON.parse(fs.readFileSync(autoPath, 'utf8'));
    const g0 = data.gates[0];
    assert.equal(g0.hardDeny, true);
    assert.equal(g0.humanStrength, 2);

    // Loosen via self-improve, then re-tighten later -> lastLoosenedAt stays set so pre-loosen double thumb cannot resurrect
    const applied = selfImprove.applyVerdicts(data, [{ gateId: g0.id, verdict: 'loosen', to: 'warn', reason: 'overridden' }], tLoosen);
    assert.equal(applied.applied.length, 1);
    const loosened = applied.data.gates[0];
    assert.equal(loosened.action, 'warn');
    assert.equal(loosened.hardDeny, undefined);
    assert.equal(loosened.humanStrength, undefined);
    assert.ok(loosened.lastLoosenedAt);
    const retightened = selfImprove.applyVerdicts(applied.data, [{ gateId: g0.id, verdict: 'tighten', to: 'block', reason: 'fired' }], new Date(tLoosen.getTime() + 60_000));
    assert.equal(retightened.data.gates[0].lastLoosenedAt, loosened.lastLoosenedAt);
    fs.writeFileSync(autoPath, JSON.stringify(retightened.data, null, 2));

    // Later strength-1 thumb arrives after loosen -> re-earns hardDeny, MUST NOT resurrect humanStrength: 2
    fs.appendFileSync(logPath, `${JSON.stringify({
      id: 'fb_post_1', signal: 'negative', strength: 1, reviewOrigin: 'human', actor: 'human',
      context: 'curl https://loosen.example.test', whatWentWrong: 'Single thumb after loosen', timestamp: t2, projectKey: 'prj_loosen',
    })}\n`);

    autoPromote.promote(logPath, { autoGatesPath: autoPath, skipRegression: true, skipReplayAudit: true });
    data = JSON.parse(fs.readFileSync(autoPath, 'utf8'));
    const reEarned = data.gates[0];
    assert.equal(reEarned.action, 'block');
    assert.equal(reEarned.hardDeny, true);
    assert.equal(reEarned.humanStrength, undefined, 'pre-loosen strength-2 must not resurrect humanStrength: 2');
  } finally {
    fs.rmSync(feedbackDir, { recursive: true, force: true });
  }
});

test('gateForIntentMatch respects off / strong / all modes and strips humanStrength on soften', () => {
  const strongGate = { id: 'auto-intent-strong', action: 'block', hardDeny: true, humanStrength: 2, intent: { kind: 'command-family', family: 'kubectl-delete' }, message: 'blocked kubectl delete' };
  const weakGate = { id: 'auto-intent-weak', action: 'block', hardDeny: true, intent: { kind: 'command-family', family: 'kubectl-apply' }, message: 'blocked kubectl apply' };
  const intentMatch = { intentOnly: true };

  // Default off: both soften to warn and drop humanStrength
  withEnv({ THUMBGATE_THUMBS_DOWN_BLOCKS: undefined, THUMBGATE_INTENT_GATES: undefined, THUMBGATE_STRICT_ENFORCEMENT: undefined, THUMBGATE_GOVERNANCE_MODE: undefined }, () => {
    const softStrong = gatesEngine.gateForIntentMatch(strongGate, intentMatch);
    assert.equal(softStrong.action, 'warn');
    assert.equal(softStrong.hardDeny, undefined);
    assert.equal(softStrong.humanStrength, undefined);
  });

  // Strong mode: enforces strongGate, softens weakGate
  withEnv({ THUMBGATE_THUMBS_DOWN_BLOCKS: 'strong', THUMBGATE_INTENT_GATES: undefined, THUMBGATE_STRICT_ENFORCEMENT: undefined, THUMBGATE_GOVERNANCE_MODE: undefined }, () => {
    assert.equal(gatesEngine.gateForIntentMatch(strongGate, intentMatch).action, 'block');
    const softWeak = gatesEngine.gateForIntentMatch(weakGate, intentMatch);
    assert.equal(softWeak.action, 'warn');
  });

  // All mode (=1): enforces both
  withEnv({ THUMBGATE_THUMBS_DOWN_BLOCKS: '1', THUMBGATE_INTENT_GATES: undefined, THUMBGATE_STRICT_ENFORCEMENT: undefined, THUMBGATE_GOVERNANCE_MODE: undefined }, () => {
    assert.equal(gatesEngine.gateForIntentMatch(strongGate, intentMatch).action, 'block');
    assert.equal(gatesEngine.gateForIntentMatch(weakGate, intentMatch).action, 'block');
  });
});

test('FREE_TIER_MAX_GATES 4-tier priority puts strong hardDeny first, then hardDeny, then strength-2, then rest', () => {
  const feedbackDir = makeTmpDir('tg-cap-');
  try {
    const mk = (id, extra = {}) => ({
      id,
      pattern: `echo\\s+${id}`,
      action: 'warn',
      severity: 'medium',
      scope: 'project',
      projectKey: 'prj_cap',
      active: true,
      ...extra,
    });
    const gates = [
      mk('g_plain_1'), mk('g_plain_2'), mk('g_plain_3'),
      mk('g_strong_warn', { strength: 2 }),
      mk('g_weak_block', { action: 'block' }),
      mk('g_approve_strong', { action: 'approve', strength: 2 }),
      mk('g_hard_weak', { action: 'block', hardDeny: true }),
      mk('g_hard_strong', { action: 'block', hardDeny: true, strength: 2, humanStrength: 2 }),
      mk('g_plain_4'), mk('g_plain_5'),
    ];
    fs.writeFileSync(path.join(feedbackDir, 'auto-promoted-gates.json'), JSON.stringify({ version: 1, gates }));

    withEnv({ THUMBGATE_FEEDBACK_DIR: feedbackDir, THUMBGATE_PRO_KEY: undefined, THUMBGATE_STRICT_ENFORCEMENT: undefined, THUMBGATE_APPROVAL_GATES: undefined }, () => {
      const cfg = gatesEngine.loadGatesConfig(undefined, undefined, { feedbackDir });
      const loadedIds = cfg.gates.filter((g) => g.id && g.id.startsWith('g_')).map((g) => g.id);
      assert.deepEqual(loadedIds.slice(0, 3), ['g_hard_strong', 'g_hard_weak', 'g_approve_strong']);
    });
    withEnv({ THUMBGATE_FEEDBACK_DIR: feedbackDir, THUMBGATE_PRO_KEY: undefined, THUMBGATE_STRICT_ENFORCEMENT: '1', THUMBGATE_APPROVAL_GATES: '0' }, () => {
      const cfg = gatesEngine.loadGatesConfig(undefined, undefined, { feedbackDir });
      const loadedIds = cfg.gates.filter((g) => g.id && g.id.startsWith('g_')).map((g) => g.id);
      assert.deepEqual(loadedIds.slice(0, 3), ['g_hard_strong', 'g_hard_weak', 'g_weak_block']);
    });
    withEnv({ THUMBGATE_THUMBS_DOWN_BLOCKS: 'strong' }, () => {
      assert.equal(gatesEngine.isDefaultHardBlock({ decision: 'deny', gate: 'g_concurrent', hardDeny: true, humanStrength: 2 }), true);
    });
  } finally {
    fs.rmSync(feedbackDir, { recursive: true, force: true });
  }
});

test('mergeLearnedStores keeps fromSession when call-store duplicate has humanStrength: 2', () => {
  const sessDir = makeTmpDir('tg-sess-'), callDir = makeTmpDir('tg-call-');
  try {
    const mk = (id, extra = {}) => ({ id, pattern: `echo\\s+${id}`, action: 'block', hardDeny: true, severity: 'high', scope: 'project', projectKey: 'prj_m', active: true, ...extra });
    fs.mkdirSync(path.join(sessDir, '.thumbgate'), { recursive: true });
    fs.mkdirSync(path.join(callDir, '.thumbgate'), { recursive: true });
    fs.writeFileSync(path.join(sessDir, '.thumbgate', 'auto-promoted-gates.json'), JSON.stringify({ version: 1, gates: [mk('shared'), mk('o1'), mk('o2'), mk('o3')] }));
    fs.writeFileSync(path.join(callDir, '.thumbgate', 'auto-promoted-gates.json'), JSON.stringify({ version: 1, gates: [mk('shared', { strength: 2, humanStrength: 2 })] }));
    withEnv({ THUMBGATE_FEEDBACK_DIR: undefined, THUMBGATE_PRO_KEY: undefined, THUMBGATE_THUMBS_DOWN_BLOCKS: '1' }, () => {
      const cfg = gatesEngine.loadGatesConfig(undefined, undefined, { sessionCwd: sessDir, cwd: callDir });
      assert.ok(cfg.gates.some((g) => g.id === 'shared' && g.humanStrength === 2));
      assert.equal(gatesEngine.gateBlocks('shared'), true);
    });
  } finally { fs.rmSync(sessDir, { recursive: true, force: true }); fs.rmSync(callDir, { recursive: true, force: true }); }
});

test('concurrent runAsync preserves hardDeny when another call loads an empty store', async () => {
  const dirA = makeTmpDir('tg-conc-a-'), dirB = makeTmpDir('tg-conc-b-');
  try {
    fs.mkdirSync(path.join(dirA, '.thumbgate'), { recursive: true });
    fs.mkdirSync(path.join(dirB, '.thumbgate'), { recursive: true });
    fs.writeFileSync(path.join(dirA, '.thumbgate', 'auto-promoted-gates.json'), JSON.stringify({ version: 1, gates: [{ id: 'g_conc', trigger: 'auto:npm run conc_target', pattern: 'npm\\s+run\\s+conc_target', action: 'block', hardDeny: true, strength: 2, humanStrength: 2, severity: 'high', message: 'blocked conc_target', scope: 'project', projectKey: 'unassigned', active: true }] }));
    fs.writeFileSync(path.join(dirB, '.thumbgate', 'auto-promoted-gates.json'), JSON.stringify({ version: 1, gates: [] }));
    for (const mode of ['1', 'strong']) {
      await withEnv({ THUMBGATE_FEEDBACK_DIR: undefined, THUMBGATE_THUMBS_DOWN_BLOCKS: mode }, async () => {
        const [outA] = await Promise.all([
          gatesEngine.runAsync({ tool_name: 'Bash', tool_input: { command: 'npm run conc_target' }, cwd: dirA }, { skipLessons: true }),
          gatesEngine.runAsync({ tool_name: 'Bash', tool_input: { command: 'npm run harmless' }, cwd: dirB }, { skipLessons: true }),
        ]);
        assert.equal(JSON.parse(outA).hookSpecificOutput.permissionDecision, 'deny', `mode=${mode} must preserve deny`);
      });
    }
  } finally { fs.rmSync(dirA, { recursive: true, force: true }); fs.rmSync(dirB, { recursive: true, force: true }); }
});

test('read-only-fast-path disables fast path for strong/2/double alongside 1', () => {
  const input = { tool_name: 'Read', tool_input: { file_path: '/tmp/readme.md' } };
  assert.equal(readOnlyFastPath.decideReadOnly(input, { THUMBGATE_THUMBS_DOWN_BLOCKS: 'strong' }), null);
  assert.equal(readOnlyFastPath.decideReadOnly(input, { THUMBGATE_THUMBS_DOWN_BLOCKS: '2' }), null);
  assert.equal(readOnlyFastPath.decideReadOnly(input, { THUMBGATE_THUMBS_DOWN_BLOCKS: 'DOUBLE' }), null);
  assert.equal(readOnlyFastPath.decideReadOnly(input, { THUMBGATE_THUMBS_DOWN_BLOCKS: '1' }), null);
});

test('send-gate persists strength: 2 on new holds and upgrades duplicate active holds monotonically (including hook-auto-capture)', () => {
  const { spawnSync } = require('node:child_process');
  const feedbackDir = makeTmpDir('tg-hold-');
  const now = Date.now();
  try {
    sendGate.writeState(feedbackDir, { holds: [], actions: [{ at: now, sessionId: 's1', kind: 'action', toolName: 'Bash', signature: 'npm run deploy', readOnly: false }], posts: {}, approved: [], holdsOff: false, taughtAt: null });
    const h1 = sendGate.placeHold({ feedbackDir, sessionId: 's1', reason: 'stop', now, strength: 1 });
    assert.ok(h1 && h1.strength === undefined);
    const cliRes = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'cli.js'), 'hook-auto-capture'], {
      input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 's1', cwd: feedbackDir, prompt: '👎👎 stop running deploy' }),
      encoding: 'utf8', env: { ...process.env, HOME: feedbackDir, THUMBGATE_FEEDBACK_DIR: feedbackDir, THUMBGATE_DISABLE_UPDATE_CHECK: '1', THUMBGATE_NO_TELEMETRY: '1' },
    });
    assert.equal(cliRes.status, 0, cliRes.stderr);
    const listed = sendGate.listHolds({ feedbackDir, now: Date.now() + 2000 });
    assert.equal(listed.holds.length, 1);
    assert.equal(listed.holds[0].strength, 2);
  } finally {
    fs.rmSync(feedbackDir, { recursive: true, force: true });
  }
});

test('strict mode intent-softened non-human block does not shadow a later approve gate', async () => {
  const dir = makeTmpDir('tg-intent-approve-');
  const ruleMutation = require('../scripts/rule-mutation');
  try {
    fs.mkdirSync(path.join(dir, '.thumbgate'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.thumbgate', 'auto-promoted-gates.json'), JSON.stringify({
      version: 1,
      gates: [
        { id: 'appr_rm', trigger: 'auto:rm -fr /tmp/x', pattern: 'rm\\s+-fr\\s+/tmp/x', action: 'approve', severity: 'high', message: 'approve rm', scope: 'project', projectKey: 'unassigned', active: true },
        { id: 'blk_rm', trigger: 'auto:rm -rf /tmp/x', pattern: 'rm\\s+-rf\\s+/tmp/x', action: 'block', severity: 'high', message: 'block rm', intent: ruleMutation.intentFor('rm -rf /tmp/x'), scope: 'project', projectKey: 'unassigned', active: true },
      ],
    }));
    await withEnv({ THUMBGATE_FEEDBACK_DIR: undefined, THUMBGATE_STRICT_ENFORCEMENT: '1', THUMBGATE_APPROVAL_GATES: undefined, THUMBGATE_INTENT_GATES: undefined, THUMBGATE_AUTONOMOUS: undefined }, async () => {
      const cfg = gatesEngine.loadGatesConfig(undefined, undefined, { cwd: dir });
      assert.equal(cfg.gates.findIndex((g) => g.id === 'blk_rm') < cfg.gates.findIndex((g) => g.id === 'appr_rm'), true);
      const syncRes = gatesEngine.evaluateGates('Bash', { command: 'rm -fr /tmp/x' }, undefined, { cwd: dir });
      const asyncRes = await gatesEngine.evaluateGatesAsync('Bash', { command: 'rm -fr /tmp/x' }, undefined, { cwd: dir });
      assert.equal(syncRes.decision, 'approve');
      assert.equal(syncRes.gate, 'appr_rm');
      assert.equal(asyncRes.decision, 'approve');
      assert.equal(asyncRes.gate, 'appr_rm');
    });
    await withEnv({ THUMBGATE_FEEDBACK_DIR: undefined, THUMBGATE_STRICT_ENFORCEMENT: undefined, THUMBGATE_GOVERNANCE_MODE: undefined, THUMBGATE_APPROVAL_GATES: undefined, THUMBGATE_INTENT_GATES: undefined, THUMBGATE_AUTONOMOUS: undefined }, async () => {
      fs.writeFileSync(path.join(dir, '.thumbgate', 'auto-promoted-gates.json'), JSON.stringify({ version: 1, gates: [
        { id: 'appr_rm', trigger: 'auto:rm -fr /tmp/x', pattern: 'rm\\s+-fr\\s+/tmp/x', action: 'approve', severity: 'high', message: 'approve rm', scope: 'project', projectKey: 'unassigned', active: true },
        { id: 'hd_rm', trigger: 'auto:rm -rf /tmp/x', pattern: 'rm\\s+-rf\\s+/tmp/x', action: 'block', hardDeny: true, severity: 'high', message: 'person rm', intent: ruleMutation.intentFor('rm -rf /tmp/x'), scope: 'project', projectKey: 'unassigned', active: true },
      ] }));
      assert.deepEqual([gatesEngine.evaluateGates('Bash', { command: 'rm -fr /tmp/x' }, undefined, { cwd: dir }), await gatesEngine.evaluateGatesAsync('Bash', { command: 'rm -fr /tmp/x' }, undefined, { cwd: dir })].map((r) => `${r.decision}:${r.gate}`), ['warn:hd_rm', 'warn:hd_rm']);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
