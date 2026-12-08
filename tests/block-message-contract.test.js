'use strict';

// Block-message contract: a hard block must say why it refuses and what to do instead.
// Anthropic's published constitution for Claude (anthropic.com/constitution) favors
// explaining the reasoning behind any rule, and says to act as a "transparent
// conscientious objector": say what you will not do so the person can act elsewhere.
// ThumbGate is not affiliated with or endorsed by Anthropic; this only applies the idea to our own messages.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { DEFAULT_HARD_BLOCK_GATE_IDS } = require('../scripts/gates-engine');
const config = require(path.join('..', 'config', 'gates', 'default.json'));

const REASON = /\b(because|irreversible|destroy|removes|tears down|deletes|wipe|cannot be undone|so that|proof)\b/i;
const NEXT_STEP = /\b(instead|run it yourself|ask the person|tell the person|stash|name the folder|narrowing filter|inventory|approval|satisfy|ask the owner|no override)\b/i;

const hardBlockGates = config.gates.filter((gate) => DEFAULT_HARD_BLOCK_GATE_IDS.has(gate.id));

test('the hard-block list still has config-defined gates to check', () => {
  assert.ok(hardBlockGates.length >= 10, `only ${hardBlockGates.length} hard-block gates found in config`);
});

for (const gate of hardBlockGates) {
  test(`hard block ${gate.id} says why and what to do instead`, () => {
    const message = String(gate.message || '');
    assert.match(message, REASON, `${gate.id} does not say why it refuses: ${message}`);
    assert.match(message, NEXT_STEP, `${gate.id} does not say what to do instead: ${message}`);
  });
}
