const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'entire-trail-report.js');
const TRAIL_ID = 'trail-123';
const BRANCH = 'feat/entire-trail-report';
const LAST_SHA = '0123456789abcdef0123456789abcdef01234567';

function withFixture(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'entire-trail-report-'));
  const fixture = path.join(dir, 'entire-fixture.js');
  const showData = {
    trail: { id: TRAIL_ID, branch: BRANCH },
    findings: [
      { id: 'F-1', blocking: true },
      { id: 'F-2', severity: 'blocking' },
      { id: 'F-3', blocking: false },
    ],
    checkpoints: [
      { sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
      { sha: LAST_SHA },
    ],
  };
  fs.writeFileSync(fixture, `#!/usr/bin/env node\n'use strict';\nif (process.env.ENTIRE_FIXTURE_FAIL) { console.error('fixture failure'); process.exit(1); }\nconst args = process.argv.slice(2).join(' ');\nif (args === 'trail show --json') process.stdout.write(${JSON.stringify(JSON.stringify(showData))} + '\\n');\nelse if (args === 'trail finding') process.stdout.write('Found 3 findings\\n2 blocking findings\\n1 non-blocking finding\\n');\nelse process.exit(2);\n`);
  fs.chmodSync(fixture, 0o755);
  try {
    run(fixture);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function invoke(fixture, args = [], extraEnv = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ENTIRE_BIN: fixture, ...extraEnv },
  });
}

test('prints the trail summary as machine-readable JSON', () => {
  withFixture((fixture) => {
    const result = invoke(fixture, ['--json']);
    assert.equal(result.status, 0);
    assert.deepEqual(JSON.parse(result.stdout), {
      branch: BRANCH,
      trailId: TRAIL_ID,
      findingCount: 3,
      blockingFindingCount: 2,
      checkpointCount: 2,
      lastCheckpointSha: LAST_SHA,
    });
  });
});

test('prints the trail summary in plain text', () => {
  withFixture((fixture) => {
    const result = invoke(fixture);
    assert.equal(result.status, 0);
    assert.equal(result.stdout, [
      `Branch: ${BRANCH}`,
      `Trail ID: ${TRAIL_ID}`,
      'Findings: 3',
      'Blocking findings: 2',
      'Checkpoints: 2',
      `Last checkpoint SHA: ${LAST_SHA}`,
      '',
    ].join('\n'));
  });
});

test('skips successfully when the Entire command fails', () => {
  withFixture((fixture) => {
    const result = invoke(fixture, [], { ENTIRE_FIXTURE_FAIL: '1' });
    assert.equal(result.status, 0);
    assert.equal(result.stdout, 'entire CLI not available - skipping trail report\n');
  });
});
