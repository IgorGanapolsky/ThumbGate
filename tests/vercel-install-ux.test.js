'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', 'public', file), 'utf8');

test('homepage hero renders Vercel-inspired obsidian line-numbered switcher and ecosystem pills', () => {
  const home = read('index.html');
  const hero = home.slice(home.indexOf('<!-- HERO -->'), home.indexOf('<section id="what-is">'));

  // Clean obsidian switcher with multi-agent tabs, sub-modes, format toggle, and line numbers
  assert.match(hero, /id="vgAgentTabs"[^>]*class="vg-tabs"/);
  for (const agent of ['claude', 'cursor', 'kiro', 'codex', 'gemini', 'hermes']) {
    assert.match(hero, new RegExp(`data-vg-agent="${agent}"`), `hero tab for ${agent}`);
  }
  for (const mode of ['auto', 'manual', 'verify']) {
    assert.match(hero, new RegExp(`data-vg-mode="${mode}"`), `hero mode ${mode}`);
  }
  for (const fmt of ['cli', 'script']) {
    assert.match(hero, new RegExp(`data-vg-format="${fmt}"`), `hero format ${fmt}`);
  }
  assert.match(hero, /class="vg-lines"/, 'line-numbered code panel');
  assert.match(hero, /id="vgCopyStep1"[^>]*class="vg-copy-icon"/, 'top-right copy icon');
  assert.match(hero, /id="vgCopyForAgent"[^>]*class="vg-agent-btn"/, 'Copy for agent footer action');
  assert.match(hero, /id="vgEcosystemPills"/, 'below-card ecosystem compatibility pills');
  assert.match(hero, /href="\/install"[^>]*class="vg-pill"[^>]*>And More ↗</);
});

test('install landing page adopts Vercel-inspired subnav, pill-framed H1, and multi-agent code switcher', () => {
  const install = read('install.html');

  assert.match(install, /class="subnav"/, 'Vercel-style sticky section subnav');
  assert.match(install, /class="vg-h1-pill">GUARDRAIL</, 'pill-framed display keyword in H1');
  assert.match(install, /id="installVgTabs"/, 'multi-agent switcher tabs');
  for (const agent of ['claude', 'grok', 'cursor', 'codex', 'gemini', 'hermes']) {
    assert.match(install, new RegExp(`data-ivg-agent="${agent}"`), `install tab for ${agent}`);
  }
  for (const mode of ['install', 'verify', 'uninstall']) {
    assert.match(install, new RegExp(`data-ivg-mode="${mode}"`), `install mode ${mode}`);
  }
  assert.match(install, /data-ivg-fmt="native"/);
  assert.match(install, /data-ivg-fmt="script"/);
  assert.match(install, /id="installVgCopy"/);
  assert.match(install, /id="installVgCopyForAgent"/);
  assert.match(install, /id="installVgPills"/);
  assert.match(install, /id="connect-panel" data-install-picker/);
});
