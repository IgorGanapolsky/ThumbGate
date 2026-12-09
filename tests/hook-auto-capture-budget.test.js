'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Field report, 9 Dec 2026 (Claude Enterprise): "UserPromptSubmit hook hook-auto-capture timed out after 30s".
// The capture scans the whole store, so it grew past the host's 30 s limit on a big store. It now runs under a budget.
const { runCapture, captureBudgetMs } = require('../scripts/capture-budget');

function fixture(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-capture-budget-'));
  const cli = path.join(dir, 'fake-cli.js');
  fs.writeFileSync(cli, body);
  const env = { ...process.env, THUMBGATE_BLOCK_LOG: path.join(dir, 'blocks.log'), THUMBGATE_FEEDBACK_DIR: dir };
  return { dir, cli, env };
}

test('a fast capture passes its output through untouched', () => {
  const { dir, cli, env } = fixture("process.stdout.write('lesson saved\\n');");
  try {
    const r = runCapture({ cli, stdin: '{}', env, budgetMs: 5000 });
    assert.equal(r.timedOut, false);
    assert.equal(r.output, 'lesson saved\n');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a slow capture answers within the budget, logs a TIMEOUT line and finishes in the background', () => {
  const marker = 'finished-in-background';
  const { dir, cli, env } = fixture(
    `const fs=require('fs');const path=require('path');
     if (process.env.THUMBGATE_CAPTURE_BACKGROUND==='1') { fs.writeFileSync(path.join(__dirname,'${marker}'),'1'); process.exit(0); }
     setTimeout(()=>{}, 20000);`);
  try {
    const t0 = Date.now();
    const r = runCapture({ cli, stdin: '{}', env, budgetMs: 700 });
    const ms = Date.now() - t0;
    assert.ok(ms < 5000, `answered in ${ms} ms, well under the host's 30 s`);
    assert.equal(r.timedOut, true);
    assert.equal(r.started, true);
    assert.match(r.output, /finishing in the background/);
    const log = fs.readFileSync(env.THUMBGATE_BLOCK_LOG, 'utf8');
    assert.match(log, /TIMEOUT hook-auto-capture/);
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(path.join(dir, marker)) && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    assert.ok(fs.existsSync(path.join(dir, marker)), 'the background run completed the capture');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a second slow capture is not queued while a background run is alive', () => {
  const { dir, cli, env } = fixture('setTimeout(()=>{}, 20000);');
  try {
    fs.writeFileSync(path.join(dir, '.capture-background.lock'), JSON.stringify({ pid: process.pid, at: Date.now() }));
    const r = runCapture({ cli, stdin: '{}', env, budgetMs: 500 });
    assert.equal(r.timedOut, true);
    assert.equal(r.started, false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the budget is clamped and defaults well under 30 s', () => {
  assert.equal(captureBudgetMs({}), 8000);
  assert.equal(captureBudgetMs({ THUMBGATE_CAPTURE_BUDGET_MS: '99999999' }), 25000);
  assert.equal(captureBudgetMs({ THUMBGATE_CAPTURE_BUDGET_MS: '10' }), 500);
});
