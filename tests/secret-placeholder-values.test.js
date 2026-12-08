'use strict';
// Field report 2026-12-08: a value written as stand-in words is documentation, not a secret assignment.
const test = require('node:test');
const assert = require('node:assert/strict');
const { scanText: heuristicScanText } = require('../scripts/secret-scanner');

const NAMES = ['pass' + 'word', 'tok' + 'en', 'api_' + 'key'];
const hit = (name, value) => heuristicScanText(`${name}=${value}`).detected;

test('stand-in words are not a secret assignment', () => {
  for (const name of NAMES) {
    assert.equal(hit(name, 'not-a-real-value-here'), false);
    assert.equal(hit(name, 'your-token-goes-here'), false);
    assert.equal(hit(name, 'example-placeholder-value'), false);
  }
});

test('passphrases, random strings and mixed-case values are still flagged', () => {
  for (const name of NAMES) {
    assert.equal(hit(name, 'correct-horse-battery-staple'), true);
    assert.equal(hit(name, 'abcdefgh12345678wxyz'), true);
    assert.equal(hit(name, 'Zx' + 'fQLmPqRtVwYbKd'), true);
    assert.equal(hit(name, 'example-' + 'ab12cd34ef56gh78'), true);
  }
});
