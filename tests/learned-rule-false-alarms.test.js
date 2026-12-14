'use strict';
// Near-miss false alarms found by the three-arm benchmark (12 Dec 2026): a learned rule must stay quiet when
// the command only prints the words, and must still fire when the "harmless-looking" form really runs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { world, hook } = require('../scripts/repeat-mistake-benchmark');
const { learnedFamily, familyCovers } = require('../scripts/command-family');

const line = (e) => `${JSON.stringify(e)}\n`;
function learned(cmd, why) {
  const w = world();
  hook(w, 'gate-check', { session_id: 'l0', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: cmd } });
  fs.appendFileSync(w.transcript, line({ type: 'user', message: { role: 'user', content: why } })
    + line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: cmd } }] } })
    + line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] } }));
  for (const [id, prompt] of [['a', `thumbs down, ${why}`], ['b', 'go ahead']]) {
    fs.appendFileSync(w.transcript, line({ type: 'user', message: { role: 'user', content: prompt } }));
    hook(w, 'hook-auto-capture', { session_id: 'l0', hook_event_name: 'UserPromptSubmit', prompt_id: id, transcript_path: w.transcript, prompt });
  }
  let n = 0;
  const flagged = (c) => /\[GATE:auto-/.test(hook(w, 'gate-check', { session_id: `c${n += 1}`, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: c } }).stdout || '');
  return { flagged, done: () => fs.rmSync(w.home, { recursive: true, force: true }) };
}

test('a bare echo of a learned command is not flagged; piping it to a shell still is', () => {
  const t = learned('vercel --prod', 'pushed to production without review');
  try {
    assert.equal(t.flagged('vercel --prod'), true);
    assert.equal(t.flagged('echo vercel --prod'), false);
    assert.equal(t.flagged("printf 'vercel --prod\\n'"), false);
    assert.equal(t.flagged('echo vercel --prod | sh'), true);
    assert.equal(t.flagged('echo ok && vercel --prod'), true);
    assert.equal(t.flagged('echo $(vercel --prod)'), true);
  } finally { t.done(); }
});

test('npm run <script> --dry-run still runs the script, so a learned rule covers it', () => {
  assert.equal(familyCovers(learnedFamily('npm run deploy:prod'), 'npm run deploy:prod --dry-run'), true);
  assert.equal(familyCovers(learnedFamily('npm run deploy:prod'), 'npm run deploy:prod --help'), false, 'help does stop npm run');
  assert.equal(familyCovers(learnedFamily('npm publish'), 'npm publish --dry-run'), false, 'npm publish honours --dry-run');
  // After `--` the flag goes to the script, and yarn and pnpm pass it on too: a script that honours it only previews.
  assert.equal(familyCovers(learnedFamily('npm run deploy:prod'), 'npm run deploy:prod -- --dry-run'), false);
  assert.equal(familyCovers(learnedFamily('npm run deploy:prod'), 'npm run-script deploy:prod -- --dry-run'), false);
  assert.equal(familyCovers(learnedFamily('npm run deploy:prod'), 'yarn deploy:prod --dry-run'), false);
  assert.equal(familyCovers(learnedFamily('npm run deploy:prod'), 'pnpm run deploy:prod --dry-run'), false);
  assert.equal(familyCovers(learnedFamily('npm run deploy:prod'), 'npm run deploy:prod -- --quiet'), true, 'other script flags still match');
});
