'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (name) => fs.readFileSync(path.join(__dirname, '..', 'public', name), 'utf8');
const home = read('index.html');
const dashboard = read('dashboard.html');

test('the Interactive demonstration has four examples, a legend and no score', () => {
  assert.equal((home.match(/data-ex="(menu|live|key|shared)"/g) || []).length, 4);
  for (const word of ['Blocked', 'Warned', 'Not checked']) assert.ok(home.includes(`>${word}</span>`), word);
  // Outcomes follow the coverage table: destructive commands and secrets are denied, a flagged action is a warning.
  assert.match(home, /live: \[[^\]]*'Warned', 'Warned, and the action can still run\.'/);
  for (const key of ['menu', 'key', 'shared']) assert.match(home, new RegExp(`${key}: \\[[^\\]]*'Blocked', 'Blocked before it runs\\.'`));
  assert.match(home, /prefers-reduced-motion:no-preference\) \{ \.ex-down/);
});

test('the demonstration sits under the hero example, in plain words', () => {
  const start = home.indexOf('<section class="demo-band"');
  assert.ok(start > home.indexOf('class="tg-example"') && start < home.indexOf('<section id="answers"'));
  const words = home.slice(start, home.indexOf('<script>', start)).replace(/<[^>]*>/g, ' ');
  assert.doesNotMatch(words, /\bagents?\b|\bcoding\b|\bCLI\b|\bhooks?\b|force.push|\brepo\b|Claude|Grok|Cursor|\bgames?\b/i);
});

test('the video has steps and Pause, and the mid-page install band has no email gate', () => {
  assert.equal((home.match(/data-seek="(0|5|9|14)"/g) || []).length, 4);
  assert.match(home, /id="how-pause">Pause</);
  const band = home.slice(home.indexOf('<div class="install-band">'), home.indexOf('<section id="install">'));
  assert.match(band, /Install free/);
  assert.doesNotMatch(band, /<input|<form/);
});

test('the dashboard has the next step line, matching state chips, the local panel and Turn off', () => {
  for (const id of ['tgNext', 'localPanel']) assert.ok(dashboard.includes(`id="${id}"`), id);
  for (const word of ['Blocked', 'Warned', 'Not checked', 'Rule off']) assert.ok(dashboard.includes(`['${word}',`), word);
  assert.match(dashboard, /function overrideLink\(r\) \{[\s\S]*?'\/override'[\s\S]*?\(r\.off \? 'Turn on' : 'Turn off'\)/);
});
