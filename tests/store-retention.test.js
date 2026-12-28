'use strict';

// `thumbgate compact`: archive, never delete. Fixtures are generated at run time.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const retention = require('../scripts/store-retention');

function makeStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-retention-'));
  const rows = Array.from({ length: 4000 }, (_, i) => JSON.stringify({ i, pad: 'p'.repeat(200) })).join('\n') + '\n';
  fs.writeFileSync(path.join(dir, 'diagnostic-log.jsonl'), rows);
  fs.writeFileSync(path.join(dir, 'audit-trail.jsonl'), rows);
  fs.writeFileSync(path.join(dir, 'feedback-log.jsonl'), '{"small":true}\n');
  const old = new Date(Date.now() - 60000);
  for (const f of fs.readdirSync(dir)) fs.utimesSync(path.join(dir, f), old, old);
  return { dir, rows };
}

test('dry run reports and changes nothing', async () => {
  const { dir, rows } = makeStore();
  const report = await retention.run({ dir, keepBytes: 100 * 1024 });
  assert.equal(report.files.length, 1);
  assert.equal(report.files[0].name, 'diagnostic-log.jsonl');
  assert.equal(fs.readFileSync(path.join(dir, 'diagnostic-log.jsonl'), 'utf8'), rows);
  assert.ok(!fs.existsSync(path.join(dir, 'archive')));
});

test('apply archives the old part byte for byte, keeps whole lines, and never touches the audit chain', async () => {
  const { dir, rows } = makeStore();
  const report = await retention.run({ dir, keepBytes: 100 * 1024, apply: true });
  const entry = report.files[0];
  assert.ok(entry.archived, JSON.stringify(entry));
  const kept = fs.readFileSync(path.join(dir, 'diagnostic-log.jsonl'), 'utf8');
  const archived = zlib.gunzipSync(fs.readFileSync(entry.archived)).toString('utf8');
  assert.equal(archived + kept, rows, 'nothing lost: archive plus kept is the original');
  assert.ok(kept.length <= 100 * 1024 + 300 && kept.length > 0);
  for (const line of kept.split('\n').filter(Boolean)) assert.doesNotThrow(() => JSON.parse(line));
  assert.equal(fs.readFileSync(path.join(dir, 'audit-trail.jsonl'), 'utf8'), rows, 'hash-chained audit trail untouched');
  assert.ok(!fs.existsSync(path.join(dir, 'diagnostic-log.jsonl.compact.tmp')));
});

test('a line appended while the log is being compacted is not lost', async () => {
  const { dir, rows } = makeStore();
  const file = path.join(dir, 'diagnostic-log.jsonl');
  const late = '{"late":true}\n';
  const report = await retention.run({ dir, keepBytes: 100 * 1024, apply: true, hooks: { afterRename: (live) => fs.appendFileSync(live, late) } });
  assert.ok(report.files[0].archived, JSON.stringify(report.files[0]));
  const kept = fs.readFileSync(file, 'utf8');
  const archived = zlib.gunzipSync(fs.readFileSync(report.files[0].archived)).toString('utf8');
  assert.equal(archived + kept, rows + late, 'archive, kept part and the late line are the original plus the append, in order');
  assert.ok(!fs.existsSync(`${file}.compacting`) && !fs.existsSync(`${file}.kept`) && !fs.existsSync(`${file}.late`));
});

test('a log written to a moment ago is skipped', async () => {
  const { dir } = makeStore();
  fs.appendFileSync(path.join(dir, 'diagnostic-log.jsonl'), '{"now":1}\n');
  const report = await retention.run({ dir, keepBytes: 100 * 1024, apply: true });
  assert.match(report.files[0].skipped, /just now/);
});

test('the hook-side trigger starts only for a big store, once a day, and can be turned off', () => {
  const { dir } = makeStore();
  assert.equal(retention.maybeAutoCompact({ dir, triggerBytes: 10 * 1024 * 1024 }, { ...process.env }), false, 'small store');
  assert.equal(retention.maybeAutoCompact({ dir, triggerBytes: 1024 }, { ...process.env, THUMBGATE_AUTO_COMPACT: '0' }), false, 'switched off');
});

test('the fail-open count survives blocks.log rotating', () => {
  const blockLog = require('../scripts/block-log');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-failopen-'));
  const env = { ...process.env, HOME: dir, THUMBGATE_BLOCK_LOG: path.join(dir, 'blocks.log') };
  delete env.THUMBGATE_SANDBOX_EVAL;
  const file = blockLog.blockLogPath(env);
  for (let i = 0; i < 3; i += 1) blockLog.appendBlockLine({ decision: 'timeout', gate: 'cursor-mcp-budget', host: 'cursor', tool: 'mcp', what: 'x', reason: 'slow' }, { env });
  fs.rmSync(file, { force: true });
  const counts = blockLog.readFailOpenCounts({ env });
  assert.equal(counts.total, 3);
  assert.equal(counts.byGate['cursor-mcp-budget'], 3);
  const text = require('../scripts/runtime-copies').formatRuntimeReport({ copies: [], mixed: false, stale: [], summary: 'ok', failOpen: counts });
  assert.match(text, /3 hook checks ran out of time/);
});

test('test runs and temp feedback dirs never pollute the real home blocks.log', () => {
  const blockLog = require('../scripts/block-log');
  const tmpFeedback = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-blocklog-iso-'));
  const fakeHome = '/nonexistent-real-home-for-test';
  try {
    // Temp THUMBGATE_FEEDBACK_DIR routes blocks.log inside the temp dir rather than HOME/.thumbgate.
    const resolved = blockLog.blockLogPath({ HOME: fakeHome, THUMBGATE_FEEDBACK_DIR: tmpFeedback });
    assert.equal(resolved, path.join(tmpFeedback, 'blocks.log'));
    const written = blockLog.appendBlockLine(
      { decision: 'block', gate: 'force-push', host: 'claude-code', tool: 'Bash', what: 'git push --force', reason: 'fixture' },
      { env: { HOME: fakeHome, THUMBGATE_FEEDBACK_DIR: tmpFeedback } },
    );
    assert.ok(written);
    assert.ok(fs.existsSync(path.join(tmpFeedback, 'blocks.log')));

    // Without THUMBGATE_BLOCK_LOG or a temp dir, NODE_TEST_CONTEXT / NODE_ENV=test skips writing to real HOME.
    const skipped = blockLog.appendBlockLine(
      { decision: 'block', gate: 'force-push', host: 'claude-code', tool: 'Bash', what: 'git push --force', reason: 'fixture' },
      { env: { HOME: fakeHome, NODE_TEST_CONTEXT: 'child' } },
    );
    assert.equal(skipped, null);
  } finally {
    fs.rmSync(tmpFeedback, { recursive: true, force: true });
  }
});
