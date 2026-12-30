'use strict';
// 23 Dec 2026 field report: a saved lesson told agents to run `npx thumbgate holds release`, which the
// tg-sec-agent-self-unblock gate refuses. A lesson may never send an agent to a person-only command.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { scrubSelfUnblockAdvice, captureFeedback } = require('../scripts/feedback-loop');

test('person-only ThumbGate commands are rewritten into "ask the person"', () => {
  for (const cmd of [
    'npx thumbgate holds release',
    'thumbgate unblock thumbs-down-hold --reason="x"',
    'npx -y thumbgate holds off',
    'thumbgate approve tg-x',
    'thumbgate unblock --reason="retry" holds',
    'thumbgate unblock holds --json',
    'thumbgate unblock tg-x --help',
    'thumbgate hook-auto-capture',
    'thumbgate cursor-prompt',
    'thumbgate kiro-capture',
    'thumbgate mcp-pin --server local',
    'node bin/cli.js holds release',
    'node ./bin/cli.js unblock tg-x',
    'node "/workspace/ThumbGate/bin/cli.js" holds release',
    "node '/workspace/ThumbGate/bin/cli.js' unblock tg-x",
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
    'thumbgate unblock --help',
    'thumbgate unblock -h',
    'thumbgate unblock --json',
    'thumbgate mcp-pin --check',
    'thumbgate mcp-pin --server local --check',
    'thumbgate mcp-pin --server api.example.com --check before deploying',
    'run thumbgate holds',
    'run npm test before saying done',
    '',
  ]) {
    assert.equal(scrubSelfUnblockAdvice(text), text, text);
  }
});

test('absolute-path Node CLI invocations are scrubbed and preserve subcommand when shortened', () => {
  const cmd = 'node /workspace/ThumbGate/bin/cli.js holds release';
  const out = scrubSelfUnblockAdvice('If held, run ' + cmd + ' myself before retrying');
  assert.match(out, /person-only ThumbGate command/);
  assert.match(out, /an agent cannot run it/);
  assert.match(out, /\[a person-only ThumbGate command: node \/workspace\/ThumbGate\/bin\/cli\.js holds release;/);

  const longCmd = 'node /home/alex/workspaces/customer-platform/production/ThumbGate/bin/cli.js holds release';
  const longOut = scrubSelfUnblockAdvice('Run ' + longCmd + ' before retrying');
  assert.match(longOut, /\[a person-only ThumbGate command: node \.\.\.\/bin\/cli\.js holds release;/);
  assert.match(longOut, /before retrying$/);
});

test('scrubSelfUnblockAdvice is idempotent and captureFeedback scrubs all lesson text fields', () => {
  const once = scrubSelfUnblockAdvice('If held, run thumbgate holds release before retrying');
  assert.equal(scrubSelfUnblockAdvice(once), once);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-scrub-capture-'));
  const savedDir = process.env.THUMBGATE_FEEDBACK_DIR;
  try {
    process.env.THUMBGATE_FEEDBACK_DIR = dir;
    const neg = captureFeedback({
      signal: 'down',
      context: 'deployment retry was blocked',
      whatWentWrong: 'Tried `thumbgate holds release` after a hold',
      whatToChange: 'Run thumbgate hook-auto-capture before retrying',
      tags: ['deployment'],
    });
    assert.equal(neg.accepted, true);
    assert.match(neg.feedbackEvent.whatWentWrong, /person-only ThumbGate command/);
    assert.match(neg.feedbackEvent.whatToChange, /person-only ThumbGate command/);
    assert.equal((neg.feedbackEvent.whatToChange.match(/person-only ThumbGate command/g) || []).length, 1);

    const pos = captureFeedback({
      signal: 'up',
      context: 'deployment succeeded cleanly',
      whatWorked: 'Skipped `thumbgate cursor-prompt` and waited for approval',
      tags: ['deployment'],
    });
    assert.equal(pos.accepted, true);
    assert.match(pos.feedbackEvent.whatWorked, /person-only ThumbGate command/);
  } finally {
    if (savedDir === undefined) delete process.env.THUMBGATE_FEEDBACK_DIR;
    else process.env.THUMBGATE_FEEDBACK_DIR = savedDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('scrubSelfUnblockAdvice runs in linear time on hostile ReDoS inputs (CodeQL #722/#723) and trims trailing sentence dots', () => {
  const dotted = scrubSelfUnblockAdvice('Run thumbgate unblock tg-x... then retry.');
  assert.match(dotted, /\[a person-only ThumbGate command: thumbgate unblock tg-x;/);
  assert.match(dotted, /\.\.\. then retry\.$/);

  const quoted = scrubSelfUnblockAdvice('Run thumbgate unblock tg-x --reason "escaped \\"quote\\" here." next');
  assert.match(quoted, /--reason "escaped \\"quote\\" here\."/);

  const hostileQuotes = `thumbgate unblock \t"${'\t\\"'.repeat(5000)}`;
  const hostileDots = `thumbgate unblock ${'.'.repeat(20000)}x`;
  const start = Date.now();
  scrubSelfUnblockAdvice(hostileQuotes);
  scrubSelfUnblockAdvice(hostileDots);
  assert.ok(Date.now() - start < 200, 'nextTailToken must stay linear-time without polynomial ReDoS');
});
