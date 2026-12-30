'use strict';
// 30 Dec 2026: in real Grok Build 1.0.122 a hard reset and a database drop ran with the ThumbGate hook installed,
// because Grok names its shell tool run_terminal_command and the gates only matched Bash.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { canonicalizeToolName } = require('../scripts/harness-tool-names');

const CLI = path.join(__dirname, '..', 'bin', 'cli.js');

test('Grok Build tool names map to the gate vocabulary', () => {
  assert.equal(canonicalizeToolName('run_terminal_command'), 'Bash');
  assert.equal(canonicalizeToolName('search_replace'), 'Edit');
  assert.equal(canonicalizeToolName('hashline_edit'), 'Edit');
  assert.equal(canonicalizeToolName('write'), 'Write');
});

test('gate-check denies catastrophic commands sent under Grok\'s shell tool name', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-grok-names-'));
  try {
    for (const [command, gate] of [
      ['git reset --hard HEAD~3', 'git-reset-hard'],
      ['rm -rf ~', 'rm-rf-home-or-root'],
      ['psql -c "DROP DATABASE prod"', 'db-drop-database-or-schema'],
    ]) {
      const res = spawnSync(process.execPath, [CLI, 'gate-check'], {
        cwd: home,
        env: { PATH: process.env.PATH, HOME: home },
        input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'run_terminal_command', tool_input: { command }, cwd: home }),
        encoding: 'utf8',
        timeout: 30000,
      });
      assert.match(res.stdout, new RegExp(`"permissionDecision":"deny".*\\[GATE:${gate}\\]`), command);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
