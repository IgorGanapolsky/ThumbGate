'use strict';

// 2026-11-30 user report: feedback captured over MCP was filed under "qoder", the folder the
// server happened to start in, instead of the repo the agent was working in.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { noteActiveProject, readActiveProjectState } = require('../scripts/feedback-paths');

test('a hook call records the git root of the working folder as the active project', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-home-'));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-work-'));
  const repo = path.join(work, 'myrepo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'src'));
  const env = { HOME: home };
  const options = { env, homeDir: home };
  noteActiveProject(path.join(repo, 'src'), options);
  const state = readActiveProjectState(options);
  assert.equal(fs.realpathSync(state.projectDir), fs.realpathSync(repo));
  // Not a git repo, or an explicit THUMBGATE_PROJECT_DIR: leave the record alone.
  noteActiveProject(work, options);
  noteActiveProject(path.join(repo, 'src'), { ...options, env: { ...env, THUMBGATE_PROJECT_DIR: work } });
  assert.equal(fs.realpathSync(readActiveProjectState(options).projectDir), fs.realpathSync(repo));
  // A long session in the same repo keeps the record fresh.
  const statePath = path.join(home, '.thumbgate', 'runtime', 'active-project.json');
  const stale = { ...JSON.parse(fs.readFileSync(statePath, 'utf8')), updatedAt: new Date(Date.now() - 40 * 60 * 1000).toISOString() };
  fs.writeFileSync(statePath, JSON.stringify(stale));
  noteActiveProject(path.join(repo, 'src'), options);
  assert.ok(Date.now() - Date.parse(readActiveProjectState(options).updatedAt) < 60 * 1000);
});
