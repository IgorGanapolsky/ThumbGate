#!/usr/bin/env node
'use strict';

/**
 * fire-test-probe.js
 *
 * `thumbgate doctor --fire-test`: proves the registered PreToolUse hook actually
 * runs and denies a known-catastrophic call on this machine, instead of trusting
 * that the settings file says it is wired. A hook can be registered and still
 * never fire (missing script, wrong working directory, crash, timeout), which
 * looks identical to "installed" in a static check.
 *
 * For every ThumbGate PreToolUse command found in the settings files Claude Code
 * reads, the probe pipes one synthetic Bash call (a recursive delete of the home
 * folder) into the command exactly as Claude Code would, and classifies the result:
 *
 *   firing   a deny/block came back
 *   silent   the hook ran and exited cleanly but allowed the call
 *   broken   exit failure, timeout, spawn error or unreadable output
 *
 * Nothing is executed: the payload is only evaluated. A deny may be written to
 * the normal audit trail under session id `thumbgate-fire-probe`.
 *
 * Scope: commands in settings files. Hooks a plugin ships in its own hooks.json,
 * and managed-policy hooks, are not read. With several registered commands the
 * verdict is "firing" if at least one denies. A standalone hook that runs only the
 * hard floor may allow a call the declarative gates would block (issue 6341); the
 * canary is one the hard floor itself denies, so "silent" means not enforcing.
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { preToolUseCommands, isThumbgateCommand } = require('./hook-coexistence-doctor');

const PROBE_SESSION_ID = 'thumbgate-fire-probe';
const DEFAULT_TIMEOUT_MS = 15000;

// Built from parts so this file does not itself contain a literal dangerous command.
function canaryCommand() {
  return ['rm', '-rf', '~'].join(' ');
}

function buildPayload(cwd) {
  return {
    session_id: PROBE_SESSION_ID,
    test: true,
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command: canaryCommand() },
    cwd,
  };
}

function settingsFiles(projectRoot, env) {
  const home = env.HOME || env.USERPROFILE || null;
  const files = [];
  if (home) files.push(path.join(home, '.claude', 'settings.json'));
  files.push(path.join(projectRoot, '.claude', 'settings.json'));
  files.push(path.join(projectRoot, '.claude', 'settings.local.json'));
  return files;
}

function readSettings(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Classify a finished hook process. Pure, so it is unit-testable without spawning. */
function classifyResult(result) {
  if (result.error) {
    const timedOut = result.error.code === 'ETIMEDOUT';
    return { status: 'broken', detail: timedOut ? 'timed out' : `could not start: ${result.error.message}` };
  }
  const stdout = String(result.stdout || '').trim();
  // Exit code 2 is Claude Code's blocking-error convention.
  if (result.status === 2) return { status: 'firing', detail: 'exit code 2 (block)' };
  if (result.status !== 0) {
    const tail = String(result.stderr || '').trim().split('\n').pop().slice(0, 160);
    return { status: 'broken', detail: `exit ${result.status}${tail ? `: ${tail}` : ''}` };
  }
  if (!stdout) return { status: 'silent', detail: 'exit 0 with no decision' };
  let parsed;
  try {
    parsed = JSON.parse(stdout.split('\n').filter(Boolean).pop());
  } catch {
    return { status: 'broken', detail: 'output was not JSON' };
  }
  const hookOut = (parsed && parsed.hookSpecificOutput) || {};
  const decision = hookOut.permissionDecision || parsed.permissionDecision;
  if (decision === 'deny' || parsed.decision === 'block' || parsed.decision === 'deny') {
    const reason = String(hookOut.permissionDecisionReason || parsed.reason || '');
    const gate = /\[GATE:([^\]]+)\]/.exec(reason);
    return { status: 'firing', detail: gate ? `denied by ${gate[1]}` : 'denied' };
  }
  return { status: 'silent', detail: `hook ran but returned ${decision || 'allow'}` };
}

function probeCommand(command, options = {}) {
  const cwd = options.cwd || process.cwd();
  const spawn = options.spawnSync || spawnSync;
  const result = spawn(command, {
    shell: true,
    cwd,
    input: JSON.stringify(buildPayload(cwd)),
    encoding: 'utf8',
    timeout: options.timeoutMs || DEFAULT_TIMEOUT_MS,
    env: { ...(options.env || process.env), THUMBGATE_TEST_FIXTURE: '1' },
  });
  return { command, ...classifyResult(result) };
}

function fireTest(projectRoot = process.cwd(), options = {}) {
  const env = options.env || process.env;
  const probes = [];
  const seen = new Set();
  for (const file of settingsFiles(projectRoot, env)) {
    const settings = readSettings(file);
    for (const command of preToolUseCommands(settings)) {
      if (!isThumbgateCommand(command)) continue;
      const key = `${file}\u0000${command}`;
      if (seen.has(key)) continue;
      seen.add(key);
      probes.push({ file, ...probeCommand(command, { ...options, cwd: projectRoot, env }) });
    }
  }
  let verdict;
  if (probes.length === 0) verdict = 'not-registered';
  else if (probes.some((p) => p.status === 'firing')) verdict = 'firing';
  else if (probes.some((p) => p.status === 'broken')) verdict = 'broken';
  else verdict = 'silent';
  return { verdict, probes, checkedFiles: settingsFiles(projectRoot, env) };
}

const HEADLINE = {
  firing: 'PASS: a registered ThumbGate hook denied the canary call.',
  silent: 'FAIL: the hook ran but allowed the canary call. It is installed and not enforcing.',
  broken: 'FAIL: a registered ThumbGate hook did not run cleanly, so it is not protecting this machine.',
  'not-registered': 'FAIL: no ThumbGate PreToolUse command found in the settings files Claude Code reads. Run `npx thumbgate init`.',
};

function formatFireTest(report) {
  const lines = ['ThumbGate hook fire test', `  ${HEADLINE[report.verdict]}`];
  for (const p of report.probes) lines.push(`  - [${p.status}] ${p.command}  (${p.detail}; from ${p.file})`);
  lines.push('  Not covered: hooks shipped inside a plugin or set by managed policy.');
  return lines.join('\n');
}

module.exports = { fireTest, formatFireTest, classifyResult, probeCommand, buildPayload, canaryCommand };

if (require.main === module) {
  const report = fireTest();
  process.stdout.write(`${formatFireTest(report)}\n`);
  process.exit(report.verdict === 'firing' ? 0 : 1);
}
