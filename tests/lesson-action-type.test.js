'use strict';

// Field report 2026-12-09: lessons match on action type first, show at most two, and none on reads.
const test = require('node:test');
const assert = require('node:assert/strict');
const f = require('../scripts/action-lesson-filter');

const SEND = 'Never post bot slop in the team chat; edit the bubble in place';
const PUSH = 'Run git push only after the thread check';

test('call types: send, push, read, edit', () => {
  assert.equal(f.callType('Bash', { command: 'gh pr comment 12 --body hi' }), 'send');
  assert.equal(f.callType('Bash', { command: 'git push origin main' }), 'push');
  assert.equal(f.callType('Bash', { command: 'git status' }), 'read');
  assert.equal(f.callType('Edit', { file_path: 'a.js' }), 'edit');
});

test('lesson types: one clear type, or none', () => {
  assert.equal(f.lessonType(SEND, []), 'send');
  assert.equal(f.lessonType(PUSH, []), 'push');
  assert.equal(f.lessonType('Keep functions short', []), null);
});

test('a send lesson shows before a send, not before a push or a read', () => {
  assert.equal(f.fitsAction(SEND, { toolName: 'Bash', toolInput: { command: 'gh pr comment 12 --body "bot slop in the team chat"' } }), true);
  assert.equal(f.fitsAction(SEND, { toolName: 'Bash', toolInput: { command: 'git push origin main' } }), false);
  assert.equal(f.fitsAction(SEND, { toolName: 'Bash', toolInput: { command: 'git status' } }), false);
});

test('a push lesson does not show before a read', () => {
  assert.equal(f.fitsAction(PUSH, { toolName: 'Bash', toolInput: { command: 'git status' } }), false);
});

test('at most two lessons per call', () => {
  assert.equal(f.MAX_LESSONS_PER_CALL, 2);
});
