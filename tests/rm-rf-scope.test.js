'use strict';
// Cursor, 1 Dec 2026: the Halo / Mac-yolo cleanup (`rm -rf ~/workspace/.../halo-old`) was refused as "rm -rf home".
// rm-rf-home-or-root now covers root, home and a top-level home folder; a path two or more levels under home passes.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const gate = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'gates', 'default.json'), 'utf8'))
  .gates.find((g) => g.id === 'rm-rf-home-or-root');
const re = new RegExp(gate.pattern);

test('home, root and top-level home folders still block', () => {
  for (const c of ['rm -rf ~', 'rm -rf ~/', 'rm -rf ~/*', 'rm -rf $HOME', 'rm -rf ${HOME}/', 'rm -rf ~/workspace', 'rm -rf ~/Library/', 'rm -rf /', 'rm -rf /*', 'ls && rm -rf ~/Documents', 'rm -rf ~/.', 'rm -rf ~/workspace/../*', 'rm -rf ~/workspace/..', 'rm -rf $HOME/a/b/../../x', 'rm -rf ~/workspace/*']) {
    assert.ok(re.test(c), c);
  }
});

test('a named folder two or more levels under home, or outside it, passes', () => {
  for (const c of ['rm -rf ~/workspace/git/igor/halo-old', 'rm -rf $HOME/workspace/old', 'rm -rf ./halo-old', 'rm -rf /tmp/x', 'rm -rf ~/Library/LaunchAgents/com.igor.mac-yolo.plist', 'rm -rf ~/workspace/old/*', 'rm -rf ~/workspace/a..b']) {
    assert.ok(!re.test(c), c);
  }
});

test('the public copy of the default gates matches', () => {
  const pub = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'connect-panel.js'), 'utf8');
  assert.ok(pub.includes(JSON.stringify(gate.pattern).slice(1, -1)));
});
