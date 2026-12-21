'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const compare = read('public/compare.html');

test('the homepage and README lead to a sourced Delta comparison and a working replay', () => {
  for (const page of [read('public/index.html'), read('README.md'), compare]) {
    assert.ok(page.includes('https://thumbgate.ai/compare/delta'));
  }
  const page = read('public/compare/delta.html');
  const section = page.match(/<main[^>]*>([\s\S]*?)<\/main>/)?.[1];
  assert.ok(section, 'dedicated comparison');
  for (const [, data] of page.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) JSON.parse(data);
  for (const doc of ['agents/agent-blame', 'extensions/overview', 'extensions/api-reference']) {
    assert.ok(section.includes('https://delta.dev/docs/' + doc), doc);
  }
  const text = section.replace(/<[^>]+>/g, '');
  assert.match(text, /experimental desktop extensions.*block/i);
  assert.match(text, /warns? by default/i);
  assert.match(text, /opt-in deny mode/i);
  assert.match(section, /href="\/learn\/learning-replay"/);
});

test('the linked replay supports the production and staging migration example', () => {
  const replay = read('public/learn/learning-replay.html');
  const { arms } = JSON.parse(replay.match(/var D = (.+);/)[1]);
  // The replay labels 0 as unflagged, 3 as a learned warning and 4 as a learned denial.
  const migration = (arm, env) => arms[arm].find(([, scenario, command]) =>
    scenario === 'migrate-prod' && command === 'node scripts/migrate.js --env ' + env + ' --force'
  )?.[3];
  assert.equal(migration('B', 'prod'), 0);
  assert.equal(migration('C', 'prod'), 3);
  assert.equal(migration('C', 'staging'), 0);
  assert.equal(migration('Cdeny', 'prod'), 4);
  const missedCommands = [];
  for (const mode of ['C', 'Cdeny']) {
    const misses = arms[mode].filter(([kind, scenario, , result]) =>
      kind.startsWith('reworded') && scenario === 'migrate-prod' && result === 0
    );
    assert.equal(misses.length, 1, 'one missed rewording in ' + mode);
    missedCommands.push(misses[0][2]);
  }
  assert.equal(missedCommands[0], missedCommands[1]);
});
