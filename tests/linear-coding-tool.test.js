'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tool = require('../scripts/linear-coding-tool');

function tmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tg-linear-home-'));
}

const command = { path: '/usr/local/bin/thumbgate', args: ['linear', 'open'], ephemeral: false };

test('install writes the openIssue custom script with the LINEAR_* variables', () => {
  const home = tmpHome();
  const out = tool.install({ home, command });
  assert.equal(out.ok, true);
  const config = JSON.parse(fs.readFileSync(path.join(home, '.linear', 'coding-tools.json'), 'utf8'));
  assert.deepEqual(config.openIssue.args, ['linear', 'open']);
  assert.equal(config.openIssue.path, '/usr/local/bin/thumbgate');
  assert.ok(config.openIssue.env.includes('LINEAR_PROMPT'));
  assert.ok(config.openIssue.env.includes('LINEAR_WORK_DIR'));
});

test('install keeps other keys and never replaces someone else\'s script without --force', () => {
  const home = tmpHome();
  const file = tool.configPath(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ openIssue: { path: '/bin/my-tool', args: [] }, other: 1 }));
  const refused = tool.install({ home, command });
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /--force/);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).openIssue.path, '/bin/my-tool');

  const forced = tool.install({ home, command, force: true });
  assert.equal(forced.ok, true);
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(config.other, 1);
  assert.equal(config.openIssue.path, '/usr/local/bin/thumbgate');
  // Re-installing over our own entry needs no --force.
  assert.equal(tool.install({ home, command }).ok, true);
});

test('install refuses a config it cannot parse instead of overwriting it', () => {
  const home = tmpHome();
  const file = tool.configPath(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{not json');
  const out = tool.install({ home, command });
  assert.equal(out.ok, false);
  assert.equal(fs.readFileSync(file, 'utf8'), '{not json');
});

test('resolveCommand falls back to node + the CLI and flags an npx cache copy', () => {
  const cmd = tool.resolveCommand({ envPath: '', cliPath: '/x/_npx/abc/node_modules/thumbgate/bin/cli.js', nodePath: '/usr/bin/node' });
  assert.equal(cmd.path, '/usr/bin/node');
  assert.deepEqual(cmd.args.slice(1), ['linear', 'open']);
  assert.equal(cmd.ephemeral, true);
});

const lessonResult = {
  title: 'Force-pushed main',
  lesson: { summary: 'Never force-push a shared branch' },
  systemResponse: { correctiveActions: [{ source: 'rule', text: 'git pull --rebase, then push' }] },
};

const scope = { feedbackDir: '/tmp/tg-linear-none', projectKey: 'proj_this' };

test('open puts matching lessons in front of the Linear prompt', () => {
  const env = { LINEAR_PROMPT: 'Fix the release push', LINEAR_ISSUE_IDENTIFIER: 'ENG-12', LINEAR_WORK_DIR: '/repo' };
  const out = tool.open({ env, dryRun: true, search: () => ({ results: [lessonResult] }), scope });
  assert.equal(out.ok, true);
  assert.equal(out.lessons, 1);
  assert.equal(out.workDir, '/repo');
  assert.equal(out.agent, 'claude');
  assert.match(out.prompt, /ThumbGate lessons that match ENG-12/);
  assert.match(out.prompt, /Never force-push a shared branch/);
  assert.match(out.prompt, /Do instead: git pull --rebase/);
  assert.ok(out.prompt.endsWith('Fix the release push'));
});

test('open passes the prompt through unchanged when nothing matches or search fails', () => {
  const env = { LINEAR_PROMPT: 'Add a button', THUMBGATE_LINEAR_AGENT: 'codex' };
  const none = tool.open({ env, dryRun: true, search: () => ({ results: [] }), scope });
  assert.equal(none.prompt, 'Add a button');
  assert.equal(none.agent, 'codex');
  const broken = tool.open({ env, dryRun: true, search: () => { throw new Error('db down'); }, scope });
  assert.equal(broken.ok, true);
  assert.equal(broken.prompt, 'Add a button');
});

test('open without a terminal writes a runnable .command handoff that quotes the work dir', () => {
  const env = { LINEAR_PROMPT: "Fix it's bug", LINEAR_ISSUE_IDENTIFIER: 'ENG/7', LINEAR_WORK_DIR: "/tmp/it's here" };
  const out = tool.open({ env, isTTY: false, platform: 'linux', search: () => ({ results: [] }), scope });
  assert.equal(out.mode, 'script');
  assert.match(path.basename(out.script), /^ENG_7\.command$/);
  const body = fs.readFileSync(out.script, 'utf8');
  assert.match(body, /cd '\/tmp\/it'\\''s here'/);
  assert.match(body, /exec 'claude' "\$\(cat '/);
  assert.equal(fs.statSync(out.script).mode & 0o111, 0o111);
});

test('open refuses to start without a Linear prompt', () => {
  const out = tool.open({ env: {}, dryRun: true });
  assert.equal(out.ok, false);
  assert.match(out.reason, /LINEAR_PROMPT/);
});

test('lesson search is scoped to the work directory\'s project, never the whole store', () => {
  let seen;
  const search = (_q, opts) => { seen = opts; return { results: [] }; };
  tool.findLessons('fix the push', { search, scope });
  assert.equal(seen.projectKey, 'proj_this');
  assert.equal(seen.feedbackDir, '/tmp/tg-linear-none');
  // Without an injected scope it resolves one from the work dir (a non-repo dir still gets a key, never undefined).
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-linear-wd-'));
  tool.findLessons('fix the push', { search, workDir: dir });
  assert.equal(typeof seen.projectKey, 'string');
  assert.ok(seen.projectKey.length > 0);
});

test('a lesson from another project in the store is not shown', () => {
  const thisKey = `repo_${'a'.repeat(64)}`;
  const otherKey = `repo_${'b'.repeat(64)}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-linear-store-'));
  fs.writeFileSync(path.join(dir, 'memory-log.jsonl'), `${JSON.stringify({
    id: 'm1', title: 'Client Acme secret rule', content: 'fix the release push for Acme', category: 'error',
    tags: ['push'], projectKey: otherKey, timestamp: '2026-12-01T00:00:00Z',
  })}\n`);
  // Control: the lesson is found in its own project, so the empty result below comes from scoping.
  assert.equal(tool.findLessons('fix the release push', { scope: { feedbackDir: dir, projectKey: otherKey } }).length, 1);
  assert.equal(tool.findLessons('fix the release push', { scope: { feedbackDir: dir, projectKey: thisKey } }).length, 0);
});

test('a failing agent run is reported as a failure with its exit status', () => {
  const env = { LINEAR_PROMPT: 'Do it', LINEAR_WORK_DIR: os.tmpdir() };
  const out = tool.open({ env, agent: 'false', isTTY: true, search: () => ({ results: [] }), scope });
  assert.equal(out.ok, false);
  assert.equal(out.status, 1);
  assert.match(out.reason, /status 1/);
  const ok = tool.open({ env, agent: 'true', isTTY: true, search: () => ({ results: [] }), scope });
  assert.equal(ok.ok, true);
  assert.equal(ok.status, 0);
});
