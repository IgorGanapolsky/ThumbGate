'use strict';

// Field report 2026-12-09: an HTML anchor with a visible label is a labelled link, not a raw URL.
const test = require('node:test');
const assert = require('node:assert/strict');
const { findRawUrl } = require('../scripts/send-gate');

test('an anchor with a label is not a raw URL', () => {
  assert.equal(findRawUrl('See <a href="https://thumbgate.ai/x">the page</a> now'), null);
  assert.equal(findRawUrl("See <a class='k' href='https://thumbgate.ai/x' target=_blank>the page</a>"), null);
});

test('an anchor with an empty or URL-only label is still a raw URL', () => {
  assert.ok(findRawUrl('<a href="https://thumbgate.ai/x"></a>'));
  assert.ok(findRawUrl('<a href="https://thumbgate.ai/x">https://thumbgate.ai/x</a>'));
});

test('a bare URL next to a labelled anchor is still caught', () => {
  assert.equal(findRawUrl('<a href="https://a.io/1">one</a> and https://b.io/2'), 'https://b.io/2');
});

test('existing labelled forms and bare URLs behave as before', () => {
  assert.equal(findRawUrl('[x](https://a.io)'), null);
  assert.equal(findRawUrl('<https://a.io|x>'), null);
  assert.equal(findRawUrl('go to https://a.io now'), 'https://a.io');
});

test('a label made only of whitespace entities is empty', () => {
  assert.ok(findRawUrl('<a href="https://a.io">&nbsp;</a>'));
  assert.ok(findRawUrl('<a href="https://a.io"> &#160; </a>'));
  assert.equal(findRawUrl('<a href="https://a.io">docs&nbsp;page</a>'), null);
});
