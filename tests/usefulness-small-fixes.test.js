'use strict';

// Igor, 2 Dec 2026, the three smaller items of the usefulness brief:
//  4. A capture run from ~/workspace/projects is stamped "projects", not the MCP server's folder ("qoder").
//  5. A bare "thumbs down" keeps the reply it rates as what went wrong, not an older message.
//  6. An excluded folder says so on the status line instead of "no human feedback".
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');

function isolate(t, extra = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-small-'));
  const feedbackDir = path.join(home, 'feedback');
  fs.mkdirSync(feedbackDir, { recursive: true });
  const saved = { ...process.env };
  const savedCwd = process.cwd();
  t.after(() => {
    process.chdir(savedCwd);
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    fs.rmSync(home, { recursive: true, force: true });
  });
  for (const key of ['INIT_CWD', 'CLAUDE_PROJECT_DIR', 'THUMBGATE_PROJECT_DIR']) delete process.env[key];
  Object.assign(process.env, { HOME: home, USERPROFILE: home, THUMBGATE_FEEDBACK_DIR: feedbackDir, THUMBGATE_NO_TELEMETRY: '1', ...extra });
  return { home, feedbackDir };
}

test('4: a capture from ~/workspace/projects is stamped "projects", whatever folder the server started in', (t) => {
  const { home } = isolate(t);
  const workspace = path.join(home, 'workspace');
  const projects = path.join(workspace, 'projects');
  fs.mkdirSync(projects, { recursive: true });
  execFileSync('git', ['init', '-q', workspace]); // an umbrella repo: no remote, no package.json, repos inside
  execFileSync('git', ['init', '-q', path.join(projects, 'client-app')]);
  const serverDir = path.join(home, 'qoder');
  fs.mkdirSync(serverDir);
  fs.writeFileSync(path.join(serverDir, 'package.json'), JSON.stringify({ name: 'qoder' }));
  process.env.CLAUDE_PROJECT_DIR = projects;
  process.env.PWD = serverDir;
  process.chdir(serverDir);
  const { clearCwdCache, resolveProjectFromCwd } = require('../scripts/project-scope');
  clearCwdCache();
  assert.equal(resolveProjectFromCwd(projects, { noCache: true }), 'projects');
  assert.equal(resolveProjectFromCwd(path.join(projects, 'sub'), { noCache: true }) || 'projects', 'projects');
  const { captureFeedback } = require('../scripts/feedback-loop');
  const res = captureFeedback({ signal: 'down', reviewOrigin: 'human', context: 'wrong folder used for the build output', whatWentWrong: 'wrote the build output into the wrong folder', whatToChange: 'write build output under dist only' });
  assert.equal(res.feedbackEvent.metadata.project, 'projects');
  assert.notEqual(res.feedbackEvent.scope.projectId, 'qoder');

  // A repo with a remote is still named by its remote, from any subfolder.
  const real = path.join(home, 'code', 'myrepo');
  fs.mkdirSync(path.join(real, 'src'), { recursive: true });
  execFileSync('git', ['init', '-q', real]);
  execFileSync('git', ['-C', real, 'remote', 'add', 'origin', 'https://github.com/acme/myrepo.git']);
  assert.equal(resolveProjectFromCwd(path.join(real, 'src'), { noCache: true }), 'myrepo');
});

test('5: a bare thumbs-down keeps the reply it rates, not an older instruction', (t) => {
  isolate(t);
  const { captureFeedback } = require('../scripts/feedback-loop');
  const res = captureFeedback({
    signal: 'down',
    reviewOrigin: 'human',
    context: 'thumbs down',
    whatWentWrong: 'thumbs down',
    chatHistory: [
      { role: 'user', content: 'stop blocking yourself' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'are you sure the deploy is live?' },
      { role: 'assistant', content: 'yes, i checked, it is live' },
    ],
    ratedTurn: { request: 'are you sure the deploy is live?', reply: 'yes, i checked, it is live' },
  });
  const ev = res.feedbackEvent;
  assert.match(ev.whatWentWrong, /^The reply to "are you sure the deploy is live\?" was thumbed down: yes, i checked, it is live/);
  assert.doesNotMatch(ev.whatWentWrong, /ignored a prior instruction|stop blocking yourself/);
  assert.doesNotMatch(String(ev.whatToChange || ''), /stop blocking yourself/);
  assert.deepEqual(ev.ratedTurn, { request: 'are you sure the deploy is live?', reply: 'yes, i checked, it is live' });

  // Words typed with the thumb still win.
  const typed = captureFeedback({ signal: 'down', reviewOrigin: 'human', context: 'you did not check the deploy', whatWentWrong: 'claimed the deploy was live without curling /health', ratedTurn: { request: 'is it live?', reply: 'yes' } });
  assert.equal(typed.feedbackEvent.whatWentWrong, 'claimed the deploy was live without curling /health');
});

test('6: an excluded folder says "excluded folder", not "no human feedback"', (t) => {
  const { home } = isolate(t);
  const excluded = path.join(home, 'workspace', 'projects');
  fs.mkdirSync(path.join(excluded, 'client-app'), { recursive: true });
  fs.mkdirSync(path.join(home, '.thumbgate'), { recursive: true });
  fs.writeFileSync(path.join(home, '.thumbgate', 'excluded-stores.txt'), '~/workspace/projects\n');
  const { computeHumanCounts } = require('../scripts/statusline-human-counts');
  const counts = computeHumanCounts({ cwd: path.join(excluded, 'client-app'), env: { ...process.env, CLAUDE_PROJECT_DIR: path.join(excluded, 'client-app') } });
  assert.equal(counts.excludedFolder, true);
  assert.equal(counts.label, 'excluded folder');

  const env = { ...process.env, CLAUDE_PROJECT_DIR: path.join(excluded, 'client-app'), PWD: path.join(excluded, 'client-app'), THUMBGATE_STATUSLINE_PLAIN: '1' };
  const out = spawnSync('bash', [path.join(ROOT, 'scripts', 'statusline.sh')], { cwd: path.join(excluded, 'client-app'), env, input: JSON.stringify({ workspace: { current_dir: path.join(excluded, 'client-app') } }), encoding: 'utf8', timeout: 60000 });
  assert.match(out.stdout, /excluded folder/, out.stdout + out.stderr);
  assert.doesNotMatch(out.stdout, /no human feedback/);

  const elsewhere = path.join(home, 'other');
  fs.mkdirSync(elsewhere);
  assert.notEqual(computeHumanCounts({ cwd: elsewhere, env: { ...process.env, CLAUDE_PROJECT_DIR: elsewhere, PWD: elsewhere } }).excludedFolder, true);
});

test('6b: the excluded check follows THUMBGATE_PROJECT_DIR like the counts do', (t) => {
  const { home } = isolate(t);
  const excluded = path.join(home, 'workspace', 'projects', 'client-app');
  const elsewhere = path.join(home, 'other');
  fs.mkdirSync(excluded, { recursive: true });
  fs.mkdirSync(elsewhere, { recursive: true });
  fs.mkdirSync(path.join(home, '.thumbgate'), { recursive: true });
  fs.writeFileSync(path.join(home, '.thumbgate', 'excluded-stores.txt'), '~/workspace/projects\n');
  const { computeHumanCounts } = require('../scripts/statusline-human-counts');
  const counts = computeHumanCounts({ env: { ...process.env, THUMBGATE_PROJECT_DIR: excluded, CLAUDE_PROJECT_DIR: '', PWD: elsewhere } });
  assert.equal(counts.excludedFolder, true);
});

test('4b: the rated reply copied into a bare thumb is not evidence of a repeated mistake', () => {
  const { downText } = require('../scripts/statusline-human-counts');
  assert.equal(downText({ whatWentWrong: 'The reply to "roll back the migration" was thumbed down: database migration rollback steps', context: 'Thumbs-down on the reply to "roll back the migration": database migration rollback steps' }), '');
  assert.equal(downText({ whatWentWrong: 'dropped the database without asking' }), 'dropped the database without asking');
});
