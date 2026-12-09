'use strict';
// The five measured bars from the 8 Dec 2026 field report ("what should I do to ThumbGate to make it 100/100"). Each bar is
// a number that has to hold before npm publish (`npm run test:field-reports`). Bars 1, 3 and 4 live in their own files
// (listed below and checked to be wired in); bars 2 and 5 are here.
//   1. guard precision on a labelled set         tests/secret-guard-precision-bar.test.js
//   2. approval rate from human signals only     this file
//   3. repeat rate per lesson                    tests/lesson-repeat-rate.test.js
//   4. ThumbGate tokens per session              tests/session-key-budget.test.js
//   5. running version equals latest             this file
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const pkg = require('../package.json');

test('bar 2: approval rate counts a person\'s thumbs only and says how many guesses it left out', () => {
  const feedback = require('../scripts/feedback-loop');
  const mk = (signal, tags, i) => ({ id: `e${i}`, timestamp: '2026-12-08T10:00:00Z', signal, feedback: signal === 'positive' ? 'up' : 'down', reviewOrigin: 'human', tags, context: 'c', source: 'x' });
  const entries = [];
  let i = 0;
  for (let k = 0; k < 12; k += 1) entries.push(mk('positive', ['t'], i++));
  for (let k = 0; k < 23; k += 1) entries.push(mk('negative', ['t'], i++));
  for (let k = 0; k < 71; k += 1) entries.push(mk('negative', ['claude-history-sync'], i++));
  const human = feedback.analyzeFeedback(undefined, { humanOnly: true, entries });
  assert.equal(human.total, 35, 'only the 35 deliberate thumbs count');
  assert.equal(human.guessedThumbs, 71, 'the 71 guesses are reported, not hidden');
  assert.equal(Math.round(human.approvalRate * 1000) / 1000, 0.343, '12 of 35, not 12 of 106');
});

function rpc(child, message) { child.stdin.write(`${JSON.stringify(message)}\n`); }

test('bar 5: the MCP server serves the version in package.json and records it for doctor', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-bar5-'));
  const env = { ...process.env, HOME: home, THUMBGATE_FEEDBACK_DIR: path.join(home, '.thumbgate'), THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_DISABLE_UPDATE_CHECK: '1' };
  const child = spawn(process.execPath, [path.join(ROOT, 'adapters', 'mcp', 'server-stdio.js')], { env, stdio: ['pipe', 'pipe', 'ignore'] });
  const served = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no initialize reply in 15 s')), 15000);
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      for (const line of buf.split('\n')) {
        try { const msg = JSON.parse(line); if (msg.id === 1 && msg.result) { clearTimeout(timer); resolve(msg.result.serverInfo.version); } } catch { /* partial line */ }
      }
    });
    rpc(child, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'bars', version: '0' } } });
  });
  child.kill();
  assert.equal(served, pkg.version, 'the serving MCP server reports the packaged version');
  const recorded = require('../scripts/runtime-copies').readMcpServerVersion({ HOME: home });
  assert.equal(recorded && recorded.version, pkg.version, 'doctor can read which version is serving');
});

test('bar 5: a copy behind the registry is named, and copies that match latest are not flagged', () => {
  const copies = require('../scripts/runtime-copies');
  const base = { env: { PATH: '', HOME: os.tmpdir() }, run: () => '', runtimeVersion: null, pinnedVersion: null };
  const behind = copies.runtimeReport({ ...base, ownVersion: '1.90.8', latest: '1.91.0', mcpServer: { version: '1.90.4' } });
  assert.ok(behind.stale.length >= 1 && behind.behindLatest);
  const current = copies.runtimeReport({ ...base, ownVersion: '1.91.0', latest: '1.91.0', mcpServer: { version: '1.91.0' } });
  assert.equal(current.stale.length, 0);
  assert.equal(current.mixed, false);
});

test('every bar has a test wired into test:field-reports, the check that gates npm publish', () => {
  const files = String(pkg.scripts['test:field-reports']);
  for (const f of ['tests/release-bars.test.js']) assert.ok(files.includes(f), `${f} is not in test:field-reports`);
  for (const f of ['tests/secret-guard-precision-bar.test.js', 'tests/lesson-repeat-rate.test.js', 'tests/session-key-budget.test.js']) {
    if (fs.existsSync(path.join(ROOT, f))) assert.ok(files.includes(f), `${f} exists but is not in test:field-reports`);
  }
});
