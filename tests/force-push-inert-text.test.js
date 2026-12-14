'use strict';

// Field report 2026-12-14 (Claude Enterprise, usefulness 35/100): the force-push gate denied a command that only wrote
// a markdown file. Words inside a heredoc body or the quoted text of echo/printf/gh/git commit are not a push.
const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluateGates, textWithoutInertForcePushMentions } = require('../scripts/gates-engine');

const PUSH_GATES = new Set(['force-push', 'deploy-force-push-main', 'push-without-thread-check', 'workflow-sentinel']);

function pushGateFor(command) {
  const result = evaluateGates('Bash', { command });
  return result && PUSH_GATES.has(result.gate) ? result.gate : null;
}

test('text that only mentions a force push does not trip the push gates', () => {
  const quoted = ['git', 'push', '--force'].join(' ');
  for (const command of [
    `cat > notes.md <<EOF\n${quoted} is bad\nEOF`,
    `echo "never run ${quoted}" > rules.md`,
    `printf 'avoid ${quoted.replace('--force', '-f')}\\n' >> docs/x.md`,
    `git commit -m "docs: explain why ${quoted} is blocked"`,
  ]) {
    assert.equal(pushGateFor(command), null, `inert text was blocked: ${command}`);
  }
});

test('a real force push still blocks, alone or after harmless text', () => {
  for (const command of [
    'git push --force origin main',
    'git push -f',
    'cd x && git push origin main --force',
    'echo ok; git push --force origin feature',
    'echo "$(git push --force origin feature)"',
  ]) {
    assert.ok(pushGateFor(command), `real force push slipped through: ${command}`);
  }
});

test('the sanitizer keeps quoted text that can still run', () => {
  assert.match(textWithoutInertForcePushMentions('echo "$(git push -f)"'), /git push -f/);
  assert.doesNotMatch(textWithoutInertForcePushMentions('echo "git push -f"'), /git push/);
});
