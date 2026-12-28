'use strict';

// Taking ThumbGate back out of Codex.
const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const { uninstall, launchesThumbGate } = require('../scripts/uninstall');

function sandbox() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-codex-uninstall-')));
  const home = path.join(dir, 'home');
  const codexHome = path.join(dir, 'work-profile');
  const project = path.join(dir, 'project');
  for (const d of [home, codexHome, project]) fs.mkdirSync(d);
  const env = {
    ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: codexHome, PATH: '/usr/bin:/bin',
    THUMBGATE_PUBLISH_STATE: 'unpublished', THUMBGATE_NO_NUDGE: '1', THUMBGATE_NO_AUTO_UPDATE: '1',
    TG_SCRIPTS: path.join(ROOT, 'scripts'), TG_HOME: home, TG_PROJECT: project,
  };
  return { dir, home, codexHome, project, env };
}

// Child scripts are fixed text: the folders they use arrive in the environment.
const wirePath = "process.env.TG_SCRIPTS + '/auto-wire-hooks.js'";
const uninstallPath = "process.env.TG_SCRIPTS + '/uninstall.js'";
const inChild = (box, script, env = box.env) => cp.spawnSync(process.execPath, ['-e', script], { cwd: box.project, env, encoding: 'utf8', timeout: 60000 });

function runUninstall(box) {
  const result = inChild(box, `require(${uninstallPath}).uninstall({ home: process.env.TG_HOME, projectDir: process.env.TG_PROJECT });`);
  assert.equal(result.status, 0, result.stderr);
}

test('uninstall removes Codex hooks and the MCP server, and keeps the rest', () => {
  const box = sandbox();
  const codex = path.join(box.home, '.codex');
  fs.mkdirSync(codex);
  fs.writeFileSync(path.join(codex, 'config.toml'), [
    'model = "keep-me"', '',
    '[mcp_servers.thumbgate]', 'command = "sh"', 'args = ["-lc", "thumbgate serve"]', '',
    '[mcp_servers.thumbgate.env]', 'A = "1"', '',
    '[mcp_servers.other]', 'command = "other"', '',
    '[hooks.pre_tool_use]', 'command = "sh"', 'args = ["-lc", "thumbgate gate-check"]', '',
  ].join('\n'));
  fs.writeFileSync(path.join(codex, 'hooks.json'), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [
    { type: 'command', command: '/x/.thumbgate/bin/thumbgate-hook gate-check' },
    { type: 'command', command: 'other-tool' },
  ] }] } }));
  try {
    const result = uninstall({ home: box.home, projectDir: box.project });
    assert.ok(result.changes.length >= 2);
    const text = fs.readFileSync(path.join(codex, 'config.toml'), 'utf8');
    assert.doesNotMatch(text, /thumbgate/);
    assert.match(text, /keep-me/);
    assert.match(text, /\[mcp_servers\.other\]/);
    const { hooks } = JSON.parse(fs.readFileSync(path.join(codex, 'hooks.json'), 'utf8'));
    assert.deepEqual(hooks.PreToolUse[0].hooks.map((h) => h.command), ['other-tool']);
  } finally {
    fs.rmSync(box.dir, { recursive: true, force: true });
  }
});

test('uninstall keeps the tables that are not ThumbGate\'s, however their headers are spelled', () => {
  const box = sandbox();
  const toml = path.join(box.codexHome, 'config.toml');
  const kept = [
    '[ mcp_servers.other ]\ncommand = "other"\n',
    '[profiles."work laptop"]\nmodel = "x"\n',
    '[mcp_servers."local.other"]\ncommand = "other"\n',
    // A sub-table holds values, not what the server launches.
    '[mcp_servers.tools]\ncommand = "tools-server"\n\n[mcp_servers.tools.env]\ncommand = "thumbgate"\n',
  ];
  fs.writeFileSync(toml, [
    '[mcp_servers.thumbgate]\ncommand = "thumbgate"\n', kept[0], kept[1],
    '[mcp_servers."local.thumbgate"]\ncommand = "thumbgate"\n', kept[2], kept[3],
  ].join(''));
  try {
    runUninstall(box);
    assert.equal(fs.readFileSync(toml, 'utf8'), kept.join(''));
  } finally {
    fs.rmSync(box.dir, { recursive: true, force: true });
  }
});

test('uninstall still removes the hooks when config.toml cannot be read', () => {
  const box = sandbox();
  fs.mkdirSync(path.join(box.codexHome, 'config.toml'));
  const file = path.join(box.codexHome, 'hooks.json');
  fs.writeFileSync(file, JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'thumbgate gate-check' }] }] } }));
  try {
    runUninstall(box);
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /gate-check/);
  } finally {
    fs.rmSync(box.dir, { recursive: true, force: true });
  }
});

test('uninstall keeps another tool\'s Codex hook that only mentions ThumbGate', () => {
  const box = sandbox();
  const codex = path.join(box.home, '.codex');
  fs.mkdirSync(codex);
  const foreign = ['/opt/audit/check.sh --skip /work/thumbgate', 'other-tool --label "thumbgate notes"'];
  const ours = ['"/x/.thumbgate/bin/thumbgate-hook" gate-check', 'npx thumbgate@latest gate-check', 'bash /old/scripts/thumbgate_session_start.sh'];
  fs.writeFileSync(path.join(codex, 'hooks.json'), JSON.stringify({ hooks: { PreToolUse: [
    { hooks: [...ours, foreign[0]].map((command) => ({ type: 'command', command })) },
    { hooks: [{ type: 'command', command: foreign[1] }] },
  ] } }));
  try {
    uninstall({ home: box.home, projectDir: box.project });
    const { hooks } = JSON.parse(fs.readFileSync(path.join(codex, 'hooks.json'), 'utf8'));
    assert.deepEqual(hooks.PreToolUse.flatMap((group) => group.hooks.map((h) => h.command)), foreign);
  } finally {
    fs.rmSync(box.dir, { recursive: true, force: true });
  }
});

test('a removal that fails half way leaves Codex hooks.json as it was', () => {
  const box = sandbox();
  const codex = path.join(box.home, '.codex');
  const hooksPath = path.join(codex, 'hooks.json');
  fs.mkdirSync(codex);
  const before = JSON.stringify({ hooks: { PreToolUse: [{ hooks: [
    { type: 'command', command: 'other-tool' },
    { type: 'command', command: '/x/.thumbgate/bin/thumbgate-hook gate-check' },
  ] }] } });
  // Every write to hooks.json, or to a file beside it named after it, stops after ten characters.
  const failWrites = `
    const fs = require('node:fs');
    const write = fs.writeFileSync;
    fs.writeFileSync = (file, data, options) => {
      if (!String(file).includes('hooks.json')) return write(file, data, options);
      write(file, String(data).slice(0, 10), options);
      throw new Error('disk full');
    };
  `;
  try {
    fs.writeFileSync(hooksPath, before);
    const script = `${failWrites}console.log(JSON.stringify(require(${uninstallPath}).uninstall({ projectDir: process.env.TG_PROJECT })));`;
    const result = inChild(box, script, { ...box.env, CODEX_HOME: codex });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /disk full/);
    assert.equal(fs.readFileSync(hooksPath, 'utf8'), before);
    assert.deepEqual(fs.readdirSync(codex).filter((name) => name.endsWith('.tmp')), []);
  } finally {
    fs.rmSync(box.dir, { recursive: true, force: true });
  }
});

test('removal stays removed when the MCP server starts again', () => {
  const box = sandbox();
  box.env.CODEX_HOME = path.join(box.home, '.codex');
  fs.mkdirSync(box.env.CODEX_HOME);
  const hooksPath = path.join(box.env.CODEX_HOME, 'hooks.json');
  const heal = `require(process.env.TG_SCRIPTS + '/codex-self-heal.js').repairCodexHooks({});`;
  try {
    assert.equal(inChild(box, `require(${wirePath}).wireCodexHooks({});`).status, 0);
    runUninstall(box);
    const removed = fs.readFileSync(hooksPath, 'utf8');
    assert.doesNotMatch(removed, /gate-check/);
    assert.equal(inChild(box, heal).status, 0);
    assert.equal(fs.readFileSync(hooksPath, 'utf8'), removed);
  } finally {
    fs.rmSync(box.dir, { recursive: true, force: true });
  }
});

test('removal keeps a config.toml hook table that only mentions ThumbGate', () => {
  const box = sandbox();
  const toml = path.join(box.home, '.codex', 'config.toml');
  const theirs = '[hooks.post_tool_use]\ncommand = "other-tool"\nargs = ["--note", "not thumbgate"]\n';
  fs.mkdirSync(path.dirname(toml));
  fs.writeFileSync(toml, theirs);
  try {
    uninstall({ home: box.home, projectDir: box.project });
    assert.equal(fs.readFileSync(toml, 'utf8'), theirs);
  } finally {
    fs.rmSync(box.dir, { recursive: true, force: true });
  }
});

test('removal judges a config.toml table by what it runs, not by a comment or a note', () => {
  const box = sandbox();
  const toml = path.join(box.home, '.codex', 'config.toml');
  const theirs = '[mcp_servers.github]\ncommand = "gh-mcp"\nargs = ["serve"] # not thumbgate\n\n';
  const hook = '[hooks.post_tool_use]\ncommand = "other-tool" # replaces thumbgate\n\n';
  const adapter = fs.readFileSync(path.join(ROOT, 'adapters', 'codex', 'config.toml'), 'utf8');
  fs.mkdirSync(path.dirname(toml));
  fs.writeFileSync(toml, `${hook}${theirs}${adapter}`);
  try {
    uninstall({ home: box.home, projectDir: box.project });
    const text = fs.readFileSync(toml, 'utf8');
    assert.match(text, /\[mcp_servers\.github\]/);
    assert.match(text, /\[hooks\.post_tool_use\]/);
    assert.doesNotMatch(text, /\[mcp_servers\.thumbgate\]|\[hooks\.pre_tool_use\]/);
  } finally {
    fs.rmSync(box.dir, { recursive: true, force: true });
  }
});

test('removal keeps another tool\'s config.json hook that only mentions ThumbGate', () => {
  const box = sandbox();
  const configPath = path.join(box.home, '.codex', 'config.json');
  const compound = 'my-audit && thumbgate gate-check';
  fs.mkdirSync(path.dirname(configPath));
  fs.writeFileSync(configPath, JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: compound }] }] } }));
  try {
    uninstall({ home: box.home, projectDir: box.project });
    assert.match(fs.readFileSync(configPath, 'utf8'), /my-audit/);
  } finally {
    fs.rmSync(box.dir, { recursive: true, force: true });
  }
});

test('a table header quoted inside a multiline string or an array is text, not a table', () => {
  const box = sandbox();
  const toml = path.join(box.codexHome, 'config.toml');
  const before = [
    'developer_instructions = """\nAdd this:\n[mcp_servers.thumbgate]\ncommand = "thumbgate"\nwith a \\""" quoted.\n"""\n',
    "notes = '''\n[mcp_servers.thumbgate]\n'''\n",
    'grid = [\n  ["a # not a comment"],\n  [1]\n]\n\n',
  ].join('');
  const after = '[profiles.work]\nprompt = """\n[hooks.pre_tool_use]\ncommand = "thumbgate gate-check"\n""""\n';
  fs.writeFileSync(toml, `${before}[mcp_servers.thumbgate]\ncommand = "thumbgate"\n\n${after}`);
  try {
    runUninstall(box);
    assert.equal(fs.readFileSync(toml, 'utf8'), before + after);
  } finally {
    fs.rmSync(box.dir, { recursive: true, force: true });
  }
});

test('uninstall leaves a config.toml with an unclosed string as it was, and says so', () => {
  const box = sandbox();
  const toml = path.join(box.codexHome, 'config.toml');
  const before = '[mcp_servers.thumbgate]\ncommand = "thumbgate"\nnote = """\n\n[profiles.work]\nmodel = "x"\n';
  fs.writeFileSync(toml, before);
  try {
    const result = inChild(box, `console.log(JSON.stringify(require(${uninstallPath}).uninstall({ home: process.env.TG_HOME, projectDir: process.env.TG_PROJECT })));`);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /unclosed string or bracket/);
    assert.equal(fs.readFileSync(toml, 'utf8'), before);
  } finally {
    fs.rmSync(box.dir, { recursive: true, force: true });
  }
});

test('a removal that fails half way leaves Codex config.toml as it was', () => {
  const box = sandbox();
  const toml = path.join(box.codexHome, 'config.toml');
  const before = 'model = "keep-me"\n\n[mcp_servers.thumbgate]\ncommand = "thumbgate"\n';
  // Every write to config.toml, or to a file beside it named after it, stops after ten characters.
  const failWrites = `
    const fs = require('node:fs');
    const write = fs.writeFileSync;
    fs.writeFileSync = (file, data, options) => {
      if (!String(file).includes('config.toml')) return write(file, data, options);
      write(file, String(data).slice(0, 10), options);
      throw new Error('disk full');
    };
  `;
  try {
    fs.writeFileSync(toml, before);
    const script = `${failWrites}console.log(JSON.stringify(require(${uninstallPath}).uninstall({ home: process.env.TG_HOME, projectDir: process.env.TG_PROJECT })));`;
    const result = inChild(box, script);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /disk full/);
    assert.equal(fs.readFileSync(toml, 'utf8'), before);
    assert.deepEqual(fs.readdirSync(box.codexHome).filter((name) => name.endsWith('.tmp')), []);
  } finally {
    fs.rmSync(box.dir, { recursive: true, force: true });
  }
});

test('a server given the word thumbgate as a value is not a ThumbGate launcher', () => {
  assert.equal(launchesThumbGate({ command: 'repo-mcp', args: ['--repo', 'thumbgate'] }), false);
  assert.equal(launchesThumbGate({ command: 'npx', args: ['-y', 'repo-mcp', '--repo', 'thumbgate'] }), false);
  for (const server of [
    { command: 'thumbgate', args: ['serve'] },
    { command: 'npx', args: ['-y', 'thumbgate@latest', 'serve'] },
    { command: 'npm', args: ['exec', '--', 'thumbgate', 'serve'] },
    { command: 'sh', args: ['-lc', 'exec thumbgate serve'] },
  ]) assert.equal(launchesThumbGate(server), true, JSON.stringify(server));
});
