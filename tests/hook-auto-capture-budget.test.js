'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Field report, 9 Dec 2026 (Claude Enterprise): "UserPromptSubmit hook hook-auto-capture timed out after 30s".
// The capture scans the whole store, so it grew past the host's 30 s limit on a big store. It now runs under a budget,
// and a slow capture is left to finish on its own (killing it would strand its event claim).
const { runCapture, captureBudgetMs } = require('../scripts/capture-budget');

function fixture(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-capture-budget-'));
  const cli = path.join(dir, 'fake-cli.js');
  fs.writeFileSync(cli, body);
  const env = { ...process.env, THUMBGATE_BLOCK_LOG: path.join(dir, 'blocks.log') };
  return { dir, cli, env };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('a fast capture passes its output through untouched', async () => {
  const { dir, cli, env } = fixture("process.stdout.write('lesson saved\\n');");
  try {
    const r = await runCapture({ cli, stdin: '{}', env, budgetMs: 5000 });
    assert.equal(r.timedOut, false);
    assert.equal(r.output, 'lesson saved\n');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a slow capture answers within the budget with its partial output, logs TIMEOUT, and is not killed', async () => {
  const marker = 'finished-capture';
  const { dir, cli, env } = fixture(
    `const fs=require('fs');const path=require('path');
     process.stdout.write('hold placed\\n');
     setTimeout(()=>{ fs.writeFileSync(path.join(__dirname,'${marker}'),'1'); }, 2000);`);
  try {
    const t0 = Date.now();
    const r = await runCapture({ cli, stdin: '{}', env, budgetMs: 700 });
    const ms = Date.now() - t0;
    assert.ok(ms < 1900, `answered in ${ms} ms, before the child finished`);
    assert.equal(r.timedOut, true);
    assert.match(r.output, /hold placed/);
    assert.match(r.output, /finishing in the background/);
    assert.match(fs.readFileSync(env.THUMBGATE_BLOCK_LOG, 'utf8'), /TIMEOUT hook-auto-capture/);
    const deadline = Date.now() + 6000;
    while (!fs.existsSync(path.join(dir, marker)) && Date.now() < deadline) await sleep(100);
    assert.ok(fs.existsSync(path.join(dir, marker)), 'the same capture ran to completion after the hook answered');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the modules the hook loads by a built path ship in the npm package', () => {
  // bin/cli.js loads these through path.join, which the static dependency check cannot see.
  const files = require('../package.json').files;
  for (const f of ['scripts/capture-budget.js', 'scripts/feedback-actor.js', 'scripts/tail-lines.js']) {
    assert.ok(files.includes(f), `${f} must be listed in package.json files`);
  }
});

test('the budget is clamped and defaults well under 30 s', () => {
  assert.equal(captureBudgetMs({}), 8000);
  assert.equal(captureBudgetMs({ THUMBGATE_CAPTURE_BUDGET_MS: '99999999' }), 25000);
  assert.equal(captureBudgetMs({ THUMBGATE_CAPTURE_BUDGET_MS: '10' }), 500);
});
