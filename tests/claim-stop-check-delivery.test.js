'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const CLI = path.join(__dirname, '..', 'bin', 'cli.js');
const UNCHECKED = 'The staging host is down right now.';

function runStopCheck(version, text = UNCHECKED) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-stop-delivery-'));
  const transcript = path.join(dir, 't.jsonl');
  const lines = [
    { type: 'user', version, message: { role: 'user', content: 'is staging up?' } },
    { type: 'assistant', version, message: { role: 'assistant', content: [{ type: 'text', text }] } },
  ];
  fs.writeFileSync(transcript, lines.map((l) => JSON.stringify(l)).join('\n'));
  const out = spawnSync(process.execPath, [CLI, 'claim-stop-check'], {
    input: JSON.stringify({ transcript_path: transcript, hook_event_name: 'Stop' }),
    encoding: 'utf8',
    cwd: dir,
    env: {
      ...process.env,
      THUMBGATE_FEEDBACK_DIR: dir,
      THUMBGATE_BLOCK_LOG: path.join(dir, 'block-log.jsonl'),
      THUMBGATE_CLAIM_VERIFIERS_PATH: '',
      THUMBGATE_CLAIM_GATE: '1',
    },
    timeout: 30000,
  });
  return String(out.stdout || '');
}

test('claim-stop-check delivers the state-claim nudge on Claude Code 2.1.163 and later', () => {
  const out = runStopCheck('2.1.170');
  assert.match(out, /additionalContext/, 'the nudge must reach Claude Code, not be dropped by the wrapper');
});

test('claim-stop-check still returns a block decision for older Claude Code', () => {
  const out = runStopCheck('2.1.100');
  assert.match(out, /"decision"\s*:\s*"block"/);
});

test('a blocking completion-gate decision still wins over the state-claim nudge', () => {
  const out = runStopCheck('2.1.170', `${UNCHECKED} README.md has 999 lines.`);
  assert.match(out, /"decision"\s*:\s*"block"/);
});
