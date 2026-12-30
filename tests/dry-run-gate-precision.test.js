'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const gates = require('../config/gates/default.json').gates;

function matches(id, command) {
  const gate = gates.find((g) => g.id === id);
  return new RegExp(gate.pattern).test(command);
}

const CASES = {
  'git-clean-force': {
    allow: ['git clean -fdn', 'git clean -f -e build -n', 'git clean -f -e -e -n', 'git clean -n -fd', 'git clean -fd --dry-run', 'git clean -ndfx build/'],
    block: [
      'git clean -fdx', 'git clean -f -d', 'git clean --force', 'git clean -fdn && git clean -fdx',
      'git clean -f -e -n', 'git clean -f -e --dry-run', 'git clean -fe -n', 'git clean -f -en',
      'git clean -f --exclude -n', 'git clean -f --exc -n', 'git clean -n --no-dry-run -f',
      'git clean -fdx # -n', 'git clean -fdx; echo -n', 'git clean -fdx $(echo -n)', 'git clean -f -- -n',
    ],
  },
  'cloud-bulk-delete': {
    allow: ['aws s3 rm s3://bucket/tmp/ --recursive --dryrun', 'aws s3 rm --dryrun s3://bucket/key'],
    block: [
      'aws s3 rm s3://bucket --recursive', 'aws s3 rm s3://bucket --recursive # --dryrun', 'aws s3 rm s3://bucket --recursive\n--dryrun',
      'aws s3 rm s3://a --dryrun && aws s3 rm s3://a --recursive',
      'aws s3 rm s3://bucket --recursive --exclude " --dryrun "',
    ],
  },
  'kubectl-bulk-delete': {
    allow: ['kubectl delete deployment web --dry-run=client -n staging', 'kubectl delete ns x --dry-run=server',
      'kubectl delete deploy web --dry-run=client   # drop --dry-run to apply',
      'kubectl delete deploy web --dry-run=client 2>&1 | head',
      'kubectl delete pod web -ndev --dry-run=client', 'kubectl delete pod web -oyaml --dry-run=client'],
    block: [
      'kubectl delete ns prod', 'kubectl delete ns prod --dry-run=none',
      'kubectl delete ns prod -l --dry-run=client', 'kubectl delete ns prod --context --dry-run=client',
      'kubectl delete ns prod -v --dry-run=client',
      'kubectl delete ns prod -n  --dry-run=client', 'kubectl delete ns prod -l\t--dry-run=client',
      'kubectl delete ns prod --dry-run=client --dry-run="none"', 'kubectl delete ns prod -\\l --dry-run=client',
      'kubectl delete pod web --dry-run=client --cache-dir a\\ # --dry-run=none',
      'kubectl delete pod web --dry-run=client --cache-dir a\\;b --dry-run=none',
      'kubectl delete pod web --dry-run=client \\\n--dry-run=none',
      'kubectl delete pod web --dry-run=client 2>&1 --dry-run=none',
      'kubectl delete pod web --dry-run=client &>/dev/null --dry-run=none',
      'kubectl delete ns prod --dry-run=client --cache-dir " # " --dry-run=none',
      'kubectl delete ns prod --dry-run=client -l "a;b" --dry-run=none', 'kubectl delete ns prod --raw --dry-run=client',
      'kubectl delete ns prod --dry-run=client --dry-run=none', 'kubectl delete ns prod # --dry-run=client', 'kubectl delete deploy web\n--dry-run=client',
      'kubectl delete ns a --dry-run=client; kubectl delete ns a',
    ],
  },
};

for (const [id, { allow, block }] of Object.entries(CASES)) {
  test(`${id} lets a dry run through and still blocks the real command`, () => {
    for (const command of allow) assert.equal(matches(id, command), false, `should allow: ${command}`);
    for (const command of block) assert.equal(matches(id, command), true, `should block: ${command}`);
  });
}

test('gate-check end to end: the hosted-bucket dry run passes and the real delete is denied', () => {
  const { spawnSync } = require('node:child_process');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-dryrun-'));
  const decide = (command) => {
    const event = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: home, session_id: 'dryrun' };
    const run = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'cli.js'), 'gate-check'], {
      input: JSON.stringify(event), encoding: 'utf8', cwd: home, timeout: 60000,
      env: { PATH: process.env.PATH, HOME: home, THUMBGATE_NO_TELEMETRY: '1' },
    });
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(run.stdout).hookSpecificOutput?.permissionDecision || 'allow';
  };
  try {
    assert.equal(decide('aws s3 rm s3://bucket/tmp/ --recursive --dryrun'), 'allow');
    assert.equal(decide('aws s3 rm s3://bucket/tmp/ --recursive'), 'deny');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('the baseline reads option values the way git and kubectl do', () => {
  const { evaluateSecurityBaseline } = require('../scripts/security-baseline');
  const decide = (command) => evaluateSecurityBaseline({ toolName: 'Bash', toolInput: { command }, cwd: '/tmp' }, { env: {} })?.decision;
  for (const command of ['git clean -f -e -n', 'git clean -f -e --dry-run', 'git clean -fe -n', 'git clean -f -en', 'git clean -f --exclude -n', 'git clean -n --no-dry-run -f']) {
    assert.equal(decide(command), 'deny', command);
  }
  for (const command of ['git clean -fdn', 'git clean -f -e build -n', 'git clean -f -e -e -n']) assert.equal(decide(command) ?? 'allow', 'allow', command);
  for (const command of ['kubectl delete ns x -l --dry-run=client', 'kubectl delete ns x -n --dry-run=client', 'kubectl delete ns x -v --dry-run=client', 'kubectl delete ns x --dry-run=client --dry-run=none']) {
    assert.equal(decide(command), 'deny', command);
  }
  for (const command of ['kubectl delete ns x -n staging --dry-run=client', 'kubectl delete ns x -ndev --dry-run=client']) {
    assert.equal(decide(command) ?? 'allow', 'allow', command);
  }
});
