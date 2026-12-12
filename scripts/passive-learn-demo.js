#!/usr/bin/env node
'use strict';
// Builds fixture Claude Code transcripts in a temp project, runs the shipped passive-learn scan,
// and prints the real session-start lines. Used for the homepage demo. Deterministic, no model call.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const pl = require('./passive-learn');

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 12, 15, 0, 0);
const iso = (ms) => new Date(ms).toISOString();
const toolUse = (id, input, sid, at) => ({ type: 'assistant', sessionId: sid, timestamp: iso(at), message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input }] } });
const toolResult = (id, text, sid, at) => ({ type: 'user', sessionId: sid, timestamp: iso(at), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text, is_error: true }] } });
const userText = (text, sid, at) => ({ type: 'user', sessionId: sid, timestamp: iso(at), message: { role: 'user', content: text } });
const failed = (cmd, err) => (sid, at) => [toolUse('t1', { command: cmd }, sid, at), toolResult('t1', `Exit code 1\n${err}`, sid, at + 1000)];

function run() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pld-repo-')));
  execFileSync('git', ['init', '-q'], { cwd: root });
  const projects = fs.mkdtempSync(path.join(os.tmpdir(), 'pld-claude-'));
  const feedback = fs.mkdtempSync(path.join(os.tmpdir(), 'pld-fb-'));
  const dir = path.join(projects, pl.encodeProjectDir(root));
  fs.mkdirSync(dir, { recursive: true });
  const sessions = [
    ['s1', 5, failed('git push', 'fatal: Authentication failed')],
    ['s2', 4, failed('git push', 'fatal: Authentication failed')],
    ['s3', 3, (sid, at) => [userText('hello there', sid, at)]],
    ['s4', 2, failed('git push', 'fatal: Authentication failed')],
  ];
  for (const [id, daysAgo, build] of sessions) {
    const at = NOW - daysAgo * DAY;
    const f = path.join(dir, `${id}.jsonl`);
    fs.writeFileSync(f, build(id, at).map((e) => JSON.stringify({ ...e, cwd: root })).join('\n') + '\n');
    fs.utimesSync(f, new Date(at + 3600000), new Date(at + 3600000));
  }
  pl.scanProject({ cwd: root, feedbackDir: feedback, claudeProjectsDir: projects, now: NOW });
  const ctx = pl.projectContext(root);
  const lines = pl.foresightLines(feedback, ctx.projectKey, { source: 'startup' });
  return { sessions: sessions.map(([id, d, b]) => ({ id, daysAgo: d, event: id === 's3' ? 'ordinary session' : 'git push failed: Authentication failed' })), sessionStartLines: lines };
}

if (require.main === module) process.stdout.write(`${JSON.stringify(run(), null, 2)}\n`);
module.exports = { run };
