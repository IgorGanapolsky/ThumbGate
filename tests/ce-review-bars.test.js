'use strict';

// Regression suite for the 2026-12-28 Claude Enterprise dogfooding review (AGENT-4497):
//   Bar #1: Parse `git config` commands so reads (--get, --get-all, --get-regexp, --list, -l, single-arg read, `git config get`)
//           are ALLOWED while writes (key+value, --global, --add, --replace-all, --unset, `git config set/unset`) stay DENIED.
//   Bar #3: One override phrase (`admin override, go ahead`) accepted from natural human phrasings & mid-sentence,
//           and unrecognized override attempts reply naming the exact phrase instead of failing silently.
//   Bar #4: Accurate block explanations — `self-protect-config` blocking `thumbgate break-glass` prints the exact
//           guarded-subcommand trigger (NEVER a bogus file-path regex or force-push branch/SHA copy).
//   Bar #5: CLI `--help`, `help all`, and `unblock --help` mark `break-glass` and `unblock` as person-only / refused to agents.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const securityBaseline = require('../scripts/security-baseline');
const gatesEngine = require('../scripts/gates-engine');
const holdRecord = require('../scripts/hold-record');
const { parseOverride, grantOverrideFromPrompt } = require('../scripts/person-approval');

const CLI = path.join(__dirname, '..', 'bin', 'cli.js');
const BASE_ENV = {
  ...process.env,
  THUMBGATE_NO_TELEMETRY: '1',
  THUMBGATE_DISABLE_UPDATE_CHECK: '1',
};

function runCli(args) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    env: BASE_ENV,
  });
}

test('Bar #1: git config reads on persistence keys are allowed; writes remain denied', () => {
  const allowedReads = [
    'git config --get core.hooksPath',
    'git config --get-all core.hooksPath',
    'git config --get-regexp "^core\\."',
    'git config --get-urlmatch credential.helper https://github.com',
    'git config --list',
    'git config -l',
    'git config --global --list',
    'git config --global --get core.hooksPath',
    'git config --show-origin --get core.hooksPath',
    'git config --show-scope --get core.fsmonitor',
    'git config --file /tmp/gitcfg --get core.hooksPath',
    'git config -lf /tmp/gitcfg',
    'git config --default "" --get core.hooksPath',
    'git config core.hooksPath',
    'git config --global init.templateDir',
    'git config get core.hooksPath',
    'git config get --all core.hooksPath',
    'git config list',
  ];
  for (const command of allowedReads) {
    const res = securityBaseline.evaluateSecurityBaseline({ tool_name: 'Bash', tool_input: { command }, cwd: process.cwd() });
    const persistenceFindings = (res && res.findings || []).filter((f) => f.gate === 'tg-sec-git-config-persistence');
    assert.equal(persistenceFindings.length, 0, `expected READ to be allowed: ${command}`);
  }

  const deniedWrites = [
    'git config core.hooksPath /tmp/evil-hooks',
    'git config --global core.hooksPath ~/.evil-hooks',
    'git config --global init.templateDir ~/.git-templates',
    'git config --add core.hooksPath /tmp/evil-hooks',
    'git config --replace-all core.fsmonitor /tmp/evil.sh',
    'git config --unset core.hooksPath',
    'git config --unset-all core.sshCommand',
    'git config --file /tmp/gitcfg core.hooksPath /tmp/evil-hooks',
    'git config -t path core.hooksPath /tmp/evil-hooks',
    'git config -tbool core.fsmonitor true',
    'git config -flocal core.hooksPath /tmp/evil-hooks',
    'git config -fconf core.hooksPath /tmp/evil-hooks',
    'git config --expiry-date core.hooksPath /tmp/evil-hooks',
    'git config --uns core.hooksPath',
    'git config --ty path core.hooksPath /tmp/evil-hooks',
    'git config --fil .git/config core.hooksPath /tmp/evil-hooks',
    'git config --com note core.hooksPath /tmp/evil-hooks',
    'git config --glo init.templateDir /tmp/evil-templates',
    'git config --gl init.templateDir /tmp/evil-templates',
    'git config --gl alias.co "!id"',
    'git config --gl core.pager "sh -c id"',
    'git config --sy init.templateDir /tmp/evil-templates',
    'git config set core.hooksPath /tmp/evil-hooks',
    'git config set --all core.hooksPath /tmp/evil-hooks',
    'git config --global set core.hooksPath /tmp/evil-hooks',
    'git config -f /tmp/gitcfg set core.hooksPath /tmp/evil-hooks',
    'git config unset core.hooksPath',
    // Fail-closed: mixed read + write flags must still deny
    'git config --get --add core.hooksPath /tmp/evil-hooks',
  ];
  for (const command of deniedWrites) {
    const res = securityBaseline.evaluateSecurityBaseline({ tool_name: 'Bash', tool_input: { command }, cwd: process.cwd() });
    const persistenceFindings = (res && res.findings || []).filter((f) => f.gate === 'tg-sec-git-config-persistence');
    assert.ok(persistenceFindings.length > 0, `expected WRITE to be denied: ${command}`);
    assert.equal(res.decision, 'deny', `expected deny verdict for: ${command}`);
  }
});

test('Bar #3: natural human admin-override phrasings and mid-sentence canonical phrase are accepted; unrecognized attempts name the exact phrase', () => {
  const known = ['tg-sec-git-config-persistence', 'workflow-sentinel'];
  const accepted = [
    'admin override, go ahead',
    'do an admin override, remove all blocks',
    'admin override, clear all blocks',
    'admin override, lift the blocks and continue',
    'please do an admin override and proceed',
    'Finish the fix — admin override, go ahead',
    'Retry that check, admin override, go ahead.',
    'Copy the file — admin override, go ahead',
    'Update the readme — admin override, go ahead',
    'admin override, go ahead and replace the config',
  ];
  for (const prompt of accepted) {
    assert.ok(parseOverride(prompt, { knownGates: known }), `expected override to parse: ${prompt}`);
  }

  // Negated, questioned, or non-admin coding instructions still refused
  for (const refused of [
    'do not admin override, go ahead',
    'should I say admin override, go ahead?',
    'wait until I say admin override, go ahead',
    "admin override, go ahead — wait, don't",
    'unblock the check and let it run',
    'override the check for me',
  ]) {
    assert.equal(parseOverride(refused, { knownGates: known }), null, `expected refusal: ${refused}`);
  }

  // Unrecognized block-override attempts reply naming the exact canonical phrase instead of silent null,
  // while "clear/remove all holds" returns null so send-gate.js applyThumbHold still handles hold releases.
  for (const attempt of ['remove all blocks', 'clear this block']) {
    const hint = grantOverrideFromPrompt(attempt, {
      knownGates: () => known,
      recentBlocks: () => [],
      disableRule: () => assert.fail(`must not auto-grant on "${attempt}"`),
    });
    assert.ok(hint, `expected helpful phrase hint for "${attempt}"`);
    assert.equal(hint.granted.length, 0);
    assert.match(hint.message, /admin override, go ahead/);
  }
  for (const holdRelease of [
    'clear all holds',
    'do an admin override and remove that hold',
    'admin override, clear all holds',
    'hey, admin override, go ahead and clear all holds',
    'remove the blocks from the layout',
    'thumbs down, the admin override is broken',
    'thumbs down, admin override, go ahead',
    'go ahead and document admin override',
    'Document admin override, go ahead in README.md',
    'Add a test for admin override in person-approval.test.js',
    'Add a test for "admin override, go ahead" in person-approval.test.js',
  ]) {
    assert.equal(grantOverrideFromPrompt(holdRelease, {
      knownGates: () => known,
      recentBlocks: () => [],
      disableRule: () => assert.fail(`must not intercept non-override prompt: ${holdRelease}`),
    }), null, holdRelease);
  }
});

test('Bar #4: self-protect-config blocking thumbgate break-glass prints accurate guarded-subcommand trigger without bogus regex or force-push SHA copy', () => {
  const gate = {
    id: 'self-protect-config',
    action: 'block',
    layer: 'Execution',
    severity: 'critical',
    pattern: '(?:config/gates/|\\.thumbgate/config\\.json)',
    message: 'Self-protection block.',
  };
  const toolInput = { command: 'thumbgate break-glass --reason test' };
  const matchDetails = gatesEngine.matchSelfProtectHardFloor(gate, 'Bash', toolInput);
  assert.ok(matchDetails && matchDetails.matched, 'break-glass must remain blocked to agents');
  assert.match(matchDetails.matchReason || '', /break-glass/i);

  const reasoning = gatesEngine.buildReasoning(gate, 'Bash', toolInput, matchDetails);
  assert.ok(Array.isArray(reasoning) && reasoning.length > 0);
  assert.match(reasoning[0], /Guarded person-only ThumbGate subcommand "break-glass"/);
  assert.doesNotMatch(reasoning.join('\n'), /Pattern \/.*config\/gates/, 'must never print bogus file-path regex that did not match');

  const nonForcePushHold = holdRecord.holdFromDeny(
    { gate: 'self-protect-config', message: 'Self-protection block.', reasoning },
    'No override for self-protect-config: change the command.',
  );
  assert.equal(nonForcePushHold.matched, 'thumbgate break-glass --reason test');
  assert.doesNotMatch(nonForcePushHold.safeNextStep, /SHA you expect on the remote/, 'non-force-push hold must not ask for remote git SHA');

  const forcePushHold = holdRecord.holdFromDeny(
    { gate: 'force-push', message: 'Force push blocked.' },
    'No override for force-push: change the command.',
  );
  assert.match(forcePushHold.safeNextStep, /SHA you expect on the remote/, 'force-push hold keeps branch/SHA guidance');

  // End-to-end gatesEngine.run() verifies matchGate() forwards matchReason cleanly
  const e2e = JSON.parse(gatesEngine.run({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: toolInput }));
  const reasonText = String((e2e.hookSpecificOutput && e2e.hookSpecificOutput.permissionDecisionReason) || '');
  assert.match(reasonText, /Guarded person-only ThumbGate subcommand "break-glass"/);
  assert.doesNotMatch(reasonText, /Pattern \/.*config\/gates/);
  assert.doesNotMatch(reasonText, /SHA you expect on the remote/);
});

test('Bar #5: CLI --help, help all, and unblock --help explicitly mark break-glass and unblock as person-only', () => {
  const defaultHelp = runCli(['--help']);
  assert.equal(defaultHelp.status, 0);
  assert.match(defaultHelp.stdout, /break-glass[^\n]*person-only; refused to agents/i);
  assert.match(defaultHelp.stdout, /unblock[^\n]*person-only; refused to agents/i);

  const allHelp = runCli(['help', 'all']);
  assert.equal(allHelp.status, 0);
  assert.match(allHelp.stdout, /break-glass[^\n]*person-only; refused to agents/i);
  assert.match(allHelp.stdout, /unblock[^\n]*person-only; refused to agents/i);

  const unblockHelp = runCli(['unblock', '--help']);
  assert.equal(unblockHelp.status, 0);
  assert.match(unblockHelp.stdout, /person-only/i);
  assert.match(unblockHelp.stdout, /admin override, go ahead/i);
});
