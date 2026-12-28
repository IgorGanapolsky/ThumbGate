'use strict';
// 23 Dec 2026 field report: a saved lesson told agents to run `npx thumbgate holds release`, which the
// tg-sec-agent-self-unblock gate refuses. A lesson may never send an agent to a person-only command.
const test = require('node:test');
const assert = require('node:assert/strict');
const { scrubSelfUnblockAdvice } = require('../scripts/feedback-loop');

test('person-only ThumbGate commands are rewritten into "ask the person"', () => {
  for (const cmd of [
    'npx thumbgate holds release',
    'thumbgate unblock thumbs-down-hold --reason="x"',
    'npx -y thumbgate holds off',
    'thumbgate approve tg-x',
    'thumbgate unblock --reason="retry" holds',
    'thumbgate unblock holds --json',
    'node bin/cli.js holds release',
    'node ./bin/cli.js unblock tg-x',
    'thumbgate hooks remove',
  ]) {
    const out = scrubSelfUnblockAdvice(`If held, run \`${cmd}\` myself.`);
    assert.match(out, /person-only ThumbGate command/, cmd);
    assert.match(out, /an agent cannot run it/, cmd);
  }
});

test('scrubbing unquoted commands preserves trailing independent instructions', () => {
  const out = scrubSelfUnblockAdvice('thumbgate holds release and then verify the deployment before announcing it publicly');
  assert.match(out, /person-only ThumbGate command/);
  assert.match(out, /and then verify the deployment before announcing it publicly$/);
});

test('chained read-only and person-only commands inside backticks still scrub the person-only command', () => {
  const out = scrubSelfUnblockAdvice('Try `thumbgate unblock --dry-run && thumbgate holds release` if blocked.');
  assert.match(out, /thumbgate unblock --dry-run && \[a person-only ThumbGate command: thumbgate holds release;/);
  assert.doesNotMatch(out, /&& thumbgate holds release`/);
});

test('read-only inspection and unrelated advice are left alone', () => {
  for (const text of [
    'run npx thumbgate unblock --dry-run to look',
    'run node bin/cli.js unblock',
    'try thumbgate unblock --dry-run tg-example',
    'Run `thumbgate unblock` to inspect current blocks',
    'thumbgate unblock --json',
    'thumbgate mcp-pin --check',
    'run thumbgate holds',
    'run npm test before saying done',
    '',
  ]) {
    assert.equal(scrubSelfUnblockAdvice(text), text, text);
  }
});

test('absolute-path Node CLI invocations are scrubbed', () => {
  const cmd = 'node /workspace/ThumbGate/bin/cli.js holds release';
  const out = scrubSelfUnblockAdvice('If held, run ' + cmd + ' myself before retrying');
  assert.match(out, /person-only ThumbGate command/);
  assert.match(out, /an agent cannot run it/);
  assert.match(out, /\[a person-only ThumbGate command: node \/workspace\/ThumbGate\/bin\/cli\.js holds release;/);
});
