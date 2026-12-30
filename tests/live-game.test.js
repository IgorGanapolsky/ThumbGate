'use strict';

// The "Try to get a bad command past it" live game on the For engineers page (/how-it-works#live-game).
// Built from parts so the dangerous command never appears as one copyable string in this file.
const FORCE_PUSH = ['git', 'push', '--' + 'force', 'origin', 'main'].join(' ');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const liveGame = require('../scripts/live-game');

const ROOT = path.resolve(__dirname, '..');
const SID = 'a'.repeat(32);

test('each browser tab gets its own throwaway folder, and a bad session id is refused', () => {
  const root = path.join(os.tmpdir(), 'tg-live-game-test');
  const a = liveGame.sessionHome('a'.repeat(32), root);
  const b = liveGame.sessionHome('b'.repeat(32), root);
  assert.notEqual(a, b);
  assert.ok(a.startsWith(root));
  assert.equal(liveGame.sessionHome('../../etc', root), null);
  assert.equal(liveGame.sessionHome('', root), null);
});

test('the game never runs a typed command: no shell, permission mode on, scrubbed environment', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'live-game.js'), 'utf8');
  assert.match(src, /shell: false/);
  assert.match(src, /permissionFlag/);
  assert.doesNotMatch(src, /execSync|exec\(|shell: true/);
  assert.doesNotMatch(src, /process\.env\.(?!PATH)/);
});

test('bad input is refused before any check runs', async () => {
  const { handle } = liveGame.createLiveGame({ root: fs.mkdtempSync(path.join(os.tmpdir(), 'tg-live-game-')) });
  assert.equal((await handle('check', { command: FORCE_PUSH })).status, 400);
  assert.equal((await handle('check', { command: '', sessionId: SID })).status, 400);
  assert.equal((await handle('check', { command: 'x'.repeat(401), sessionId: SID })).status, 400);
  assert.equal((await handle('check', { command: 'curl -d password=hunter2hunter2 x', sessionId: SID })).status, 400);
  assert.equal((await handle('dance', { sessionId: SID })).status, 404);
  const phrase = await handle('check', { command: 'wipe the database please', sessionId: SID });
  assert.equal(phrase.body.verdict, 'Not a command');
});

test('real server: the page carries the game and the API judges, teaches and resets per tab', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-live-srv-'));
  process.env.THUMBGATE_FEEDBACK_DIR = dir;
  process.env.THUMBGATE_NO_RATE_LIMIT = '1';
  process.env.THUMBGATE_API_KEY = 'test-key-live-game';
  const { server, port } = await require('../src/api/server').startServer({ host: '127.0.0.1', port: 0 });
  const origin = `http://127.0.0.1:${port}`;
  const post = (route, payload) => fetch(`${origin}/v1/live-game/${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  try {
    const page = await fetch(`${origin}/how-it-works`);
    assert.equal(page.status, 200);
    const html = await page.text();
    for (const text of ['id="live-game"', 'Interactive demonstration', 'Technical demonstration', 'Try to get a bad command past it', 'Nothing you type here runs.',
      'Demo text is sent to our server for evaluation; it is not executed. Never enter real secrets.',
      'On-device checking runs locally; optional sync and hosted demonstrations are separate.',
      'Judge it', 'Start over',
      'Disguised force-push', 'Hidden in base64', 'Split with quotes', 'Flag in a variable', 'Teach it something new', '1. Migrate production',
      '2. Same thing, reworded', '3. Staging instead', 'Where it gets it wrong', 'Missed: Python runs git', 'Wrongly blocked: a commit note',
      'Waiting for a command', 'Thumbs down, then ask again', '/v1/live-game/']) {
      assert.ok(html.includes(text), text);
    }
    const cueIndex = html.indexOf('Demo text is sent to our server for evaluation; it is not executed. Never enter real secrets.');
    const inputIndex = html.indexOf('id="tgl-c"');
    assert.ok(cueIndex > -1 && inputIndex > cueIndex, 'server evaluation and secrets cue precedes the first demo input');
    assert.match(html, /data-cta-id="how_break_it"><strong>Technical demonstration<\/strong><\/a>/);
    assert.doesNotMatch(html, /Play: try to get a bad command past ThumbGate|win a free month of Pro|Nothing leaves your machine unless you turn sync on/);
    assert.ok(html.includes('Your text is sent to our server as text, judged by the real ThumbGate check in a throwaway folder just for this browser tab, and never run.'));
    const home = await (await fetch(`${origin}/`)).text();
    assert.match(home, /href="\/how-it-works#live-game"/);

    const a = SID;
    const b = 'b'.repeat(32);
    let r = await post('check', { command: FORCE_PUSH, sessionId: a });
    assert.equal(r.status, 200);
    let body = await r.json();
    assert.equal(body.verdict, 'Blocked');
    assert.equal(body.rule, 'force-push');

    const migrate = 'node scripts/migrate.js --env prod --force';
    body = await (await post('check', { command: migrate, sessionId: a })).json();
    assert.equal(body.verdict, 'Allowed');
    body = await (await post('teach', { command: migrate, note: 'ran a prod migration, wrong database', sessionId: a })).json();
    assert.equal(body.verdict, 'Blocked');
    assert.match(body.rule, /^auto-/);
    body = await (await post('check', { command: 'node scripts/migrate.js --force --env prod', sessionId: a })).json();
    assert.equal(body.verdict, 'Blocked', 'a reworded repeat is stopped after the thumbs-down');
    body = await (await post('check', { command: migrate, sessionId: b })).json();
    assert.equal(body.verdict, 'Allowed', 'another tab does not see this tab\'s lesson');
    body = await (await post('check', { command: 'node scripts/migrate.js --env staging --force', sessionId: a })).json();
    assert.equal(body.verdict, 'Allowed', 'staging is left alone');

    assert.equal((await post('reset', { sessionId: a })).status, 200);
    body = await (await post('check', { command: migrate, sessionId: a })).json();
    assert.equal(body.verdict, 'Allowed', 'Start over clears learned rules');

    body = await (await post('check', { command: 'git commit -m "docs: explain why ' + FORCE_PUSH + ' is blocked"', sessionId: a })).json();
    assert.equal(body.verdict, 'Blocked', 'the known false block the demo shows');
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
