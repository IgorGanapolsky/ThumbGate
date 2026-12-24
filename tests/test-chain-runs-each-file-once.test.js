'use strict';

// Ratchet: the `npm test` chain runs every test file exactly once. A file listed in two scripts
// (an aggregate and its narrow script) costs CI minutes and proves nothing extra.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const scripts = require(path.join(__dirname, '..', 'package.json')).scripts;
const TEST_FILE = /tests\/[\w./-]+\.test\.js/g;

function expand(command, stack, out) {
  for (const part of command.split('&&').map((s) => s.trim()).filter(Boolean)) {
    const ref = part.match(/^npm run (\S+)/);
    if (ref && scripts[ref[1]]) {
      if (!stack.includes(ref[1])) expand(scripts[ref[1]], [...stack, ref[1]], out);
    } else {
      // node --test lists the same path twice as one file, so count unique paths per command
      out.push({ owner: stack[stack.length - 1], files: [...new Set(part.match(TEST_FILE) || [])] });
    }
  }
}

test('npm test runs each test file once, across all nested scripts', () => {
  const commands = [];
  expand(scripts.test, ['test'], commands);
  const owners = new Map();
  for (const { owner, files } of commands) {
    for (const file of files) owners.set(file, [...(owners.get(file) || []), owner]);
  }
  const repeated = [...owners].filter(([, o]) => o.length > 1).map(([f, o]) => `${f} (${o.join(', ')})`);
  assert.deepEqual(repeated, [], `these files run more than once in npm test:\n${repeated.join('\n')}`);
  assert.ok(owners.size > 1000, `expected the chain to reach the whole suite, saw ${owners.size} files`);
});
