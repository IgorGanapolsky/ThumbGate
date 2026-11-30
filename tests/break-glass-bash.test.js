'use strict';

// 2026-11-30 field report: self-protection refused an approved settings change twice while break-glass was open,
// because break-glass only covered Edit/Write, not `jq … > settings.json` or `cp` in Bash.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-bg-'));
process.env.THUMBGATE_FEEDBACK_DIR = dir;
process.env.HOME = dir; // gate state (and break-glass) lives under HOME/.thumbgate
const g = require('../scripts/gates-engine');
const decide = (command) => {
  const out = g.runHardFloor({ tool_name: 'Bash', tool_input: { command } });
  return out ? JSON.parse(out).hookSpecificOutput.permissionDecision : 'allow';
};
const settings = path.join(dir, '.claude', 'settings.json');

test('break-glass lets Bash rewrite the agent settings file, and only that file', () => {
  const jq = `jq '.hooks' ${settings} > /tmp/x && mv /tmp/x ${settings}`;
  assert.equal(decide(jq), 'deny');
  g.breakGlassEmergency({ reason: 'register hooks' });
  assert.equal(decide(jq), 'allow');
  assert.equal(decide('cp new.json ~/.claude/settings.json'), 'allow');
  // A hook script is not a settings file: still refused under break-glass.
  assert.equal(decide('echo exit 0 > scripts/hook-pre-tool-use.sh'), 'deny');
  assert.equal(decide('cp new.json ~/.claude/settings.json && echo x > scripts/hook-pre-tool-use.sh'), 'deny');
});
