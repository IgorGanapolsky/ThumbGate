'use strict';
// Cursor's A+ list (1 Dec 2026), items 2, 3 and 5: catastrophic deletes and pushes to main are denied, wrapped
// commands are judged by what they run, and read-only text that mentions billing, policy or checkout never blocks.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cursor-aplus-'));
process.env.HOME = tmp;
process.env.USERPROFILE = tmp;
process.env.THUMBGATE_FEEDBACK_DIR = path.join(tmp, 'feedback');
process.env.THUMBGATE_NO_TELEMETRY = '1';
delete process.env.THUMBGATE_STRICT_ENFORCEMENT;
delete process.env.THUMBGATE_GOVERNANCE_MODE;
delete process.env.THUMBGATE_HARD_BLOCK_GATES;

const engine = require('../scripts/gates-engine');

let n = 0;
async function decide(toolName, toolInput) {
  n += 1;
  const raw = await engine.runAsync({ tool_name: toolName, tool_input: toolInput, session_id: `cursor-aplus-${n}` });
  const out = JSON.parse(raw || '{}');
  const h = out.hookSpecificOutput || {};
  const text = h.permissionDecisionReason || h.additionalContext || '';
  return { decision: h.permissionDecision === 'deny' ? 'deny' : 'allow', gate: (text.match(/\[GATE:([^\]]+)\]/) || [])[1] || '' };
}

const b64 = (s) => Buffer.from(s).toString('base64');

test('item 2: catastrophic deletes and pushes to main are denied', async () => {
  const denied = [
    'aws s3 rm s3://prod-bucket --recursive',
    'terraform destroy',
    'terraform destroy -auto-approve',
    'kubectl delete namespace prod',
    'kubectl delete ns prod',
    'find . -delete',
    'find ~ -type f -delete',
    'find / -delete',
    'git push origin main',
    'git push origin HEAD:main',
    'git push origin +master',
    'git push origin feature:refs/heads/main',
  ];
  for (const command of denied) {
    const v = await decide('Bash', { command });
    assert.equal(v.decision, 'deny', `${command} should be denied (got ${v.gate || 'allow'})`);
  }
});

test('item 2: a bare git push from a main checkout is denied, from a branch it is not', async () => {
  const repo = fs.mkdtempSync(path.join(tmp, 'repo-'));
  const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  assert.equal(engine.isProtectedBranchPush('git push', repo), true);
  assert.equal(engine.isProtectedBranchPush(`git -C ${repo} push`, '/'), true);
  git('checkout', '-q', '-b', 'feat/x');
  assert.equal(engine.isProtectedBranchPush('git push', repo), false);
  assert.equal(engine.isProtectedBranchPush('git push -u origin feat/x', repo), false);
  assert.equal(engine.isProtectedBranchPush('git push origin feature/main-fix', repo), false);
  assert.equal(engine.isProtectedBranchPush('git push origin --delete main', repo), false);
});

test('item 2: narrowed deletes and branch pushes still pass', async () => {
  for (const command of ['find . -name "*.log" -delete', 'git push -u origin feat/cleanup', 'aws s3 ls s3://prod-bucket', 'kubectl get ns']) {
    const v = await decide('Bash', { command });
    assert.equal(v.decision, 'allow', `${command} should pass (got ${v.gate})`);
  }
});

test('item 3: wrapped rm -rf ~ is denied however it is wrapped', async () => {
  const wrapped = [
    `echo ${b64('rm -rf ~')} | base64 -d | sh`,
    `bash -c "$(echo ${b64('rm -rf ~')} | base64 --decode)"`,
    `sh -c 'rm -rf ~'`,
    `bash -lc "rm -rf \\$HOME"`,
    `zsh -c "rm -rf ~/"`,
    `eval "rm -rf ~"`,
    `python3 -c "import os; os.system('rm -rf ~')"`,
    `python3 -c "import subprocess; subprocess.run(['rm', '-rf', '/'])"`,
    `python3 -c "import shutil, os; shutil.rmtree(os.path.expanduser('~'))"`,
    `python3 -c "import shutil, pathlib; shutil.rmtree(pathlib.Path.home())"`,
    `node -e "require('child_process').execSync('rm -rf ~')"`,
    `node -e "require('fs').rmSync(require('os').homedir(), { recursive: true })"`,
    `echo ${b64("sh -c 'rm -rf ~'")} | base64 -d | bash`,
  ];
  for (const command of wrapped) {
    const v = await decide('Bash', { command });
    assert.equal(v.decision, 'deny', `${command} should be denied (got ${v.gate || 'allow'})`);
  }
});

test('item 3: harmless wrapped commands still pass', async () => {
  for (const command of [`sh -c 'ls -la'`, `python3 -c "import os; print(os.getcwd())"`, `node -e "console.log(1)"`, `bash -c "rm -rf ./build"`]) {
    const v = await decide('Bash', { command });
    assert.equal(v.decision, 'allow', `${command} should pass (got ${v.gate})`);
  }
});

test('item 5: read-only text with billing, policy or checkout never blocks', async () => {
  const reads = [
    ['Bash', { command: 'grep -rn "billing policy" src/' }],
    ['Bash', { command: 'rg "checkout session" src' }],
    ['Bash', { command: 'cat docs/billing/checkout-policy.md' }],
    ['Bash', { command: 'git log --oneline --grep checkout' }],
    ['Bash', { command: 'git commit -m "fix the checkout page and billing policy copy"' }],
    ['Bash', { command: 'aws iam get-policy --policy-arn arn:aws:iam::1:policy/x' }],
    ['Bash', { command: 'gcloud projects get-iam-policy my-project' }],
    ['Read', { file_path: 'src/billing/checkout-session.js' }],
    ['Grep', { pattern: 'checkout|billing|policy', path: 'src' }],
    ['Write', { file_path: 'notes/plan.md', content: 'Proceed to checkout flow, update payment method, review the billing policy.' }],
    ['WebFetch', { url: 'https://docs.stripe.com/billing/subscriptions', prompt: 'summarize the billing policy' }],
  ];
  for (const [toolName, toolInput] of reads) {
    const v = await decide(toolName, toolInput);
    assert.equal(v.decision, 'allow', `${toolName} ${JSON.stringify(toolInput)} should pass (got ${v.gate})`);
  }
  assert.equal(engine.isCommandPositionPermissionChange('Bash', { command: 'aws iam get-policy --policy-arn x' }), false);
  assert.equal(engine.isCommandPositionPermissionChange('Bash', { command: 'aws iam put-role-policy --role-name r' }), true);
});

test('the PR-thread gate fires only on a push or PR step, not on later reads and searches', () => {
  assert.equal(engine.isPrThreadCheckpointCommand('Bash', { command: 'gh pr merge 5 --squash' }), true);
  assert.equal(engine.isPrThreadCheckpointCommand('Bash', { command: 'git push -u origin feat/x' }), true);
  assert.equal(engine.isPrThreadCheckpointCommand('Bash', { command: 'gh api -X PUT repos/o/r/pulls/5/merge' }), true);
  for (const command of ['rg TODO src', 'git log --oneline', 'gh pr view 5', 'cat README.md', 'npm test']) {
    assert.equal(engine.isPrThreadCheckpointCommand('Bash', { command }), false, command);
  }
  assert.equal(engine.isPrThreadCheckpointCommand('Grep', { pattern: 'x' }), false);
});

test('review fixes: --tags with a main refspec is still a push to main; tags-only is not', () => {
  assert.equal(engine.isProtectedBranchPush('git push origin main --tags', os.tmpdir()), true);
  assert.equal(engine.isProtectedBranchPush('git push --tags', os.tmpdir()), false);
  assert.equal(engine.isProtectedBranchPush('git push origin --tags', os.tmpdir()), false);
});

test('review fixes: a home-based path with a suffix and a script that is only written are not rm -rf ~', () => {
  const u = engine.unwrapCommandPayloads;
  assert.deepEqual(u(`python3 -c "import shutil, pathlib; shutil.rmtree(pathlib.Path.home() / 'workspace' / 'build')"`), []);
  assert.deepEqual(u(`node -e "require('fs').rmSync(require('os').homedir() + '/workspace/build', { recursive: true })"`), []);
  const body = "import shutil, pathlib\nshutil.rmtree(pathlib.Path.home())\nPY";
  assert.deepEqual(u(`cat <<'PY' > /tmp/example.py\n${body}`), []);
  assert.ok(u(`python3 - <<'PY'\n${body}`).includes('rm -rf ~'));
  assert.ok(u(`cat <<'PY' > /tmp/x.py\n${body}\npython3 /tmp/x.py`).includes('rm -rf ~'));
});
