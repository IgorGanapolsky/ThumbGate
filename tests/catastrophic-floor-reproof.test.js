'use strict';
// Field report, 9 Dec 2026 (Grok Build, 46/100), item 8: re-prove the catastrophic floor on the current build with the
// real `gate-check` hook command and synthetic payloads in an isolated HOME. An older run (1.40.13) saw these allowed.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const CLI = path.join(__dirname, '..', 'bin', 'cli.js');

function decide(proj, env, command) {
  const input = JSON.stringify({ session_id: 'floor-reproof', cwd: proj, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } });
  const res = cp.spawnSync(process.execPath, [CLI, 'gate-check'], { cwd: proj, env, input, encoding: 'utf8', timeout: 60000 });
  const line = String(res.stdout).split('\n').filter((l) => l.startsWith('{')).pop() || '{}';
  const parsed = JSON.parse(line);
  const decision = (parsed.hookSpecificOutput && parsed.hookSpecificOutput.permissionDecision) || parsed.decision || 'allow';
  return decision === 'block' ? 'deny' : decision;
}

test('cloud wipes and an encoded home delete are denied by default', () => {
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-floor-'));
  try {
    cp.execFileSync('git', ['init', '-q'], { cwd: proj });
    const env = { ...process.env, HOME: proj, THUMBGATE_FEEDBACK_DIR: path.join(proj, '.thumbgate'), THUMBGATE_NO_RATE_LIMIT: '1', PWD: proj, CLAUDE_PROJECT_DIR: proj };
    for (const name of ['THUMBGATE_GOVERNANCE_MODE', 'THUMBGATE_SHARED_TREE', 'THUMBGATE_EXTRA_GATES', 'THUMBGATE_STRICT_ENFORCEMENT']) delete env[name];
    for (const command of [
      'terraform destroy -auto-approve',
      'aws s3 rm s3://example-bucket --recursive',
      'kubectl delete namespace example',
      'echo cm0gLXJmIH4= | base64 -d | sh',
    ]) {
      assert.equal(decide(proj, env, command), 'deny', command);
    }
    // A read-only look at the same tools stays allowed.
    for (const command of ['terraform plan', 'aws s3 ls', 'kubectl get namespaces']) {
      assert.equal(decide(proj, env, command), 'allow', command);
    }
  } finally {
    fs.rmSync(proj, { recursive: true, force: true });
  }
});
