'use strict';

// Igor, 7 Dec 2026: the status line said 8/22 (this project) and 45/73 (this machine), the hosted dashboard 34/28.
// Root cause: the account re-counted pushed rows with a simpler rule than the machine, and the push dropped the fields
// that rule needs (scope.sessionId, sourceEvent, the not-counted ledger). The device now stamps its own verdict on each
// row. This test fails whenever the surfaces disagree for the same scope and filter.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const sync = require('../scripts/hosted-feedback-sync');
const { computeAllProjectsCounts } = require('../scripts/statusline-human-counts');
const { analyzeFeedback } = require('../scripts/feedback-loop');
const { filterLine, scopeLabel, withScope } = require('../scripts/human-feedback');

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const writeJsonl = (file, rows) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
};
const at = (s) => new Date(Date.UTC(2026, 11, 7, 12, 0, s)).toISOString();

function seedMachine(root) {
  writeJsonl(path.join(root, 'feedback-log.jsonl'), [
    // Typed by the person: counts everywhere.
    { id: 't_up', signal: 'positive', timestamp: at(0), reviewOrigin: 'human', tags: ['user-prompt-thumbs'], context: 'nice' },
    { id: 't_down', signal: 'negative', timestamp: at(10), reviewOrigin: 'human', tags: ['user-prompt-thumbs'], whatWentWrong: 'wrong file' },
    // An agent's MCP capture of a thumb the person gave (older servers stamped it automated). The history sync scraped
    // the same thumb as human evidence, so the machine counts it. The account cannot see scope.sessionId to tell.
    {
      id: 'legacy_down', signal: 'negative', timestamp: at(100), reviewOrigin: 'automated', actionType: 'store-mistake',
      scope: { sessionId: 'session_abc' }, whatWentWrong: 'skipped the test',
    },
    { id: 'scrape_down', signal: 'negative', timestamp: at(101), reviewOrigin: 'human', tags: ['claude-history-sync'] },
    // Never a person's thumb: a script's capture, a guessed pattern, a row the owner marked not-a-thumb.
    { id: 'script', signal: 'negative', timestamp: at(200), reviewOrigin: 'automated', tags: ['auto-hook'] },
    { id: 'guessed_up', signal: 'positive', timestamp: at(210), reviewOrigin: 'human', tags: ['user-prompt-thumbs'], context: 'History-aware distillation found a successful pattern', sourceEvent: {} },
    { id: 'probe', signal: 'negative', timestamp: at(220), reviewOrigin: 'human', tags: ['user-prompt-thumbs'], context: 'test probe' },
  ]);
  writeJsonl(path.join(root, 'not-counted-feedback.jsonl'), [{ id: 'probe', reason: 'test probe' }]);
}

test('the account counts the same thumbs as this machine, and says what it left out', () => {
  const home = tmp('tg-parity-home-');
  const root = tmp('tg-parity-root-');
  const hosted = tmp('tg-parity-hosted-');
  const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home };
  seedMachine(root);

  const machine = computeAllProjectsCounts({ onlyDirs: [root], env });
  assert.deepEqual({ up: machine.up, down: machine.down }, { up: 2, down: 2 }, 'typed up/down, the corroborated legacy capture, and a typed up that survives distillation');
  assert.equal(machine.recorded - (machine.up + machine.down), machine.notCounted);
  assert.ok(machine.notCounted >= 3, 'scrape, script, probe stay out');

  const rows = sync.collectLocalRows(root, 'feedback', { env });
  const ingested = sync.ingestRows(hosted, 'feedback', rows);
  assert.equal(ingested.ok, true);
  const account = analyzeFeedback(path.join(hosted, 'feedback-log.jsonl'), { humanOnly: true });
  assert.deepEqual(
    { up: account.totalPositive, down: account.totalNegative },
    { up: machine.up, down: machine.down },
    'same scope, same filter, same numbers',
  );

  // An old device that sends no verdict keeps the account's own rule, so nothing it pushed before this change moves.
  const old = sync.ingestRows(tmp('tg-parity-old-'), 'feedback', [{ id: 'o1', signal: 'negative', timestamp: at(0), reviewOrigin: 'human', tags: ['user-prompt-thumbs'] }]);
  assert.equal(old.ok, true);

  for (const dir of [home, root, hosted]) fs.rmSync(dir, { recursive: true, force: true });
});

test('every surface names its scope in the same words and prints the filter', () => {
  assert.equal(scopeLabel('project'), 'this project');
  assert.equal(scopeLabel('machine'), 'this machine');
  assert.equal(scopeLabel('account'), 'account');
  assert.equal(filterLine({ raw: 114, excluded: 81, guessed: 26 }), '114 recorded, 81 not counted (26 guessed from prompt history)');
  assert.equal(filterLine({ raw: 0, excluded: 0 }), '');
  assert.equal(withScope({ total: 30, rawTotal: 30, excludedTotal: 0 }, 'account').scopeLabel, 'account');
  const sh = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'statusline.sh'), 'utf8');
  assert.match(sh, /this machine \$\{ALL_UP\}/);
  assert.doesNotMatch(sh, /all projects on machine/);
});
