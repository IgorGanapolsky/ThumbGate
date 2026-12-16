'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { hooks } = require('../.codex/hooks.json');

test('Codex forwards every Entire event with the original stdin and preserves ThumbGate capture', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'entire codex '));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cli = path.join(dir, 'entire');
  const input = '{"fixture":"hello world"}\n';
  const run = (event, extra = {}) => spawnSync('/bin/sh', ['.codex/entire.sh', event], {
    cwd: path.join(__dirname, '..'), input, encoding: 'utf8', env: { PATH: dir, VERSION_STATUS: '1', ...extra },
  });
  function unavailable() {
    const start = run('session-start');
    assert.equal(start.status, 0);
    assert.match(JSON.parse(start.stdout).systemMessage, /Entire CLI unavailable/);
  }
  unavailable();
  const stop = run('stop');
  assert.equal(stop.status, 0);
  assert.equal(stop.stdout, '');
  fs.writeFileSync(cli, `#!/bin/sh
if [ "$1" = --version ]; then
  read -r unwanted && exit 1
  exit "$VERSION_STATUS"
fi
IFS= read -r payload
printf '%s %s\\n' "$*" "$payload"
exit 7
`, { mode: 0o700 });
  unavailable();
  const events = ['SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PostToolUse', 'SubagentStart', 'SubagentStop', 'Stop'];
  for (const name of events) {
    const event = name.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase()).slice(1);
    const commands = hooks[name].flatMap((group) => group.hooks.map((hook) => hook.command));
    const expected = ['sh .codex/entire.sh ' + event];
    if (name === 'UserPromptSubmit') expected.unshift('node bin/cli.js hook-auto-capture');
    assert.deepEqual(commands, expected);
    const result = run(event, { VERSION_STATUS: '0' });
    assert.equal(result.status, 7);
    assert.equal(result.stdout, 'hooks codex ' + event + ' ' + input);
  }
});
