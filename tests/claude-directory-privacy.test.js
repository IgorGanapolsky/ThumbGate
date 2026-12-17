'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

// Inspect the submitted directory, including hidden files and skill references.
// Never follow a symlink outside the artifact or invoke any plugin commands.
const root = path.resolve(__dirname, '../plugins/claude-directory');
const manifest = '.claude-plugin/plugin.json';
const files = new Map();

function inspect(relative) {
  const file = path.join(root, relative);
  const stat = fs.lstatSync(file);
  if (stat.isDirectory()) {
    for (const name of fs.readdirSync(file)) inspect(path.posix.join(relative, name));
    return;
  }
  assert.ok(stat.isFile(), 'Expected a regular file at ' + relative);
  files.set(relative, stat);
}
inspect('');

function read(relative) {
  assert.ok(files.has(relative), 'Missing ' + relative);
  return fs.readFileSync(path.join(root, relative), 'utf8');
}

test('Directory plugin exposes only the hosted HTTP MCP server and static skills', () => {
  const plugin = JSON.parse(read(manifest));
  assert.deepEqual(plugin.mcpServers, {
    thumbgate: { type: 'http', url: 'https://thumbgate.ai/mcp' },
  });
  for (const key of ['hooks', 'commands', 'agents', 'lspServers', 'settings']) {
    assert.ok(!Object.hasOwn(plugin, key), 'Unexpected plugin entry point ' + key);
  }
  if (plugin.skills) assert.match(plugin.skills, /^(?:\.\/)?skills\/?$/);
  for (const [file, stat] of files) {
    assert.equal(stat.mode & 0o111, 0, file + ' is executable');
    if ([manifest, '.claude-plugin/icon.png', 'README.md', 'LICENSE'].includes(file)) continue;
    assert.match(file, /^skills\/[^/]+\/.+\.md$/, 'Unexpected bundle file ' + file);
  }
});

const forbidden = {
  'package downloads or runners': /\b(?:npx|bunx|uvx|curl|wget|dlx|(?:npm|pnpm|yarn|bun|pip3?)\s+(?:exec|install|add|i|ci))\b/i,
  'skill hooks or inline shell expansion': /^\s*hooks\s*:|!`/im,
  'chat history or raw tool data': /\b(?:conversationWindow|chatHistory|recent\s+turns|lastAction|transcript_path)\b/i,
  'session-start retrieval': /\bsession[\s-]?start\b[^.]{0,120}\b(?:feedback_summary|prevention_rules|capture_feedback)\b/i,
  'capture before clarification': /\b(?:log|capture|save|record)\s+it,?\s+then\s+ask\b|\bright after a thumbs[- ]down\b/i,
  'promises of blocking': /\b(?:will (?:start )?|always |automatically )block(?:s|ing)?\b|\bthe next [^.]{1,60} is stopped\b/i,
};

for (const [risk, pattern] of Object.entries(forbidden)) {
  test('Directory instructions exclude ' + risk, () => {
    for (const file of files.keys()) {
      if (!file.endsWith('.md') && file !== manifest) continue;
      const match = read(file).match(pattern);
      assert.ok(!match, file + ' contains ' + match?.[0]);
    }
  });
}

for (const skill of ['feedback', 'guard']) {
  test('Directory ' + skill + ' requires explicit user intent and sanitized, structured feedback', () => {
    const text = read('skills/thumbgate-' + skill + '/SKILL.md');
    assert.match(text, /\b(?:explicit(?:ly)?|only when)\b[^.]{0,100}\buser\b|\buser\b[^.]{0,100}\bexplicit(?:ly)?\b/i);
    assert.match(text, /\b(?:sanitiz\w*|redact\w*)\b/i);
    assert.match(text, /\bask\b/i);
    for (const field of ['capture_feedback', 'signal', 'context', 'whatWentWrong', 'whatToChange']) {
      assert.match(text, new RegExp('\\b' + field + '\\b'), field);
    }
  });
}

test('Directory manifest stays at or above the submitted 1.50.1 release', () => {
  const { version } = JSON.parse(read(manifest));
  assert.match(version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
  const [major, minor, patch] = version.split('.').map(Number);
  assert.ok(major > 1 || (major === 1 && (minor > 50 || (minor === 50 && patch >= 1))),
    'Directory version regressed to ' + version);
});

test('Directory listing explains consent and conditional rule creation', () => {
  for (const text of [JSON.parse(read(manifest)).description, read('README.md')]) {
    assert.doesNotMatch(text, /turns? [^.\n]{0,60}into a (?:prevention )?rule/i);
    assert.match(text, /confirm/i);
  }
  assert.match(read('README.md'), /separate[^.\n]*hook/i);
});
