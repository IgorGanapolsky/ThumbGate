'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { getPipelineCompass, formatPipelineCompass, AXES } = require('../src/pipeline-compass');

test('compass has six named axes and refuses trading claims', () => {
  assert.equal(AXES.length, 6);
  const report = getPipelineCompass({ projectRoot: path.join(__dirname, '..') });
  assert.equal(report.axes.length, 6);
  assert.match(report.motto, /Pipeline first/);
  assert.match(report.source, /Not an RL trading platform/);
  assert.doesNotMatch(formatPipelineCompass(report), /Sharpe|portfolio/i);
});

// A missing project .mcp.json is a warning, not an error, since feedback still saves
// without it (mcp-wiring-doctor). So an empty project is ready to capture, with no data yet.
test('empty project can capture but has no data yet', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-compass-'));
  const report = getPipelineCompass({
    projectRoot: dir,
    feedbackDir: path.join(dir, 'feedback'),
    env: { ...process.env, THUMBGATE_FEEDBACK_DIR: path.join(dir, 'feedback') },
  });
  assert.equal(report.wiring, 'warning');
  assert.equal(report.ready, true);
  assert.equal(report.feedbackRows, 0);
  assert.equal(report.axes.find((axis) => axis.id === 'data').pass, false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('feedback rows light the data axis', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-compass-data-'));
  const feedbackDir = path.join(dir, 'feedback');
  fs.mkdirSync(feedbackDir, { recursive: true });
  fs.writeFileSync(path.join(feedbackDir, 'feedback-log.jsonl'), '{"id":"1"}\n');
  const report = getPipelineCompass({
    projectRoot: dir,
    feedbackDir,
    env: { ...process.env, THUMBGATE_FEEDBACK_DIR: feedbackDir },
  });
  assert.equal(report.feedbackRows, 1);
  assert.equal(report.axes.find((axis) => axis.id === 'data').pass, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

// root ignores directory permissions, so chmod 0o555 cannot make the directory read-only there.
const RUNNING_AS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0;

test('implement axis fails when feedback directory exists but is not writable', { skip: RUNNING_AS_ROOT && 'root ignores chmod 0o555' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-compass-ro-'));
  const feedbackDir = path.join(dir, 'feedback');
  fs.mkdirSync(feedbackDir, { recursive: true });
  fs.chmodSync(feedbackDir, 0o555);
  const report = getPipelineCompass({
    projectRoot: dir,
    feedbackDir,
    env: { ...process.env, THUMBGATE_FEEDBACK_DIR: feedbackDir },
  });
  assert.equal(report.axes.find((axis) => axis.id === 'implement').pass, false);
  fs.chmodSync(feedbackDir, 0o755);
  fs.rmSync(dir, { recursive: true, force: true });
});
