'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const extension = import('../adapters/delta/index.js');
const terminal = command => ({ tool: 'terminal', input: { command } });
const ctx = { workingDirectory: os.tmpdir() };

test('Delta 0.1 registers one terminal reviewer and leaves other tools alone', async () => {
  const manifest = require('../adapters/delta/package.json');
  assert.equal(manifest.private, true);
  assert.deepEqual(manifest.delta, { apiVersion: '0.1', extension: './index.js' });
  const handlers = [];
  (await extension).default({ onToolCall: fn => handlers.push(fn) });
  assert.equal(handlers.length, 1);
  for (const tool of ['read_file', 'powershell', 'mcp_terminal']) {
    assert.equal(await handlers[0]({ tool }), undefined);
  }
});

test('Delta maps the real baseline to a veto or no opinion without running commands', async t => {
  const cwd = process.cwd();
  const workingDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-delta-'));
  t.after(() => fs.rmSync(workingDirectory, { recursive: true, force: true }));
  const previous = process.env.THUMBGATE_ENFORCEMENT;
  t.after(() => {
    if (previous === undefined) delete process.env.THUMBGATE_ENFORCEMENT;
    else process.env.THUMBGATE_ENFORCEMENT = previous;
  });
  let review;
  (await extension).default({ onToolCall: fn => { review = fn; } });
  const check = command => review(terminal(command), { workingDirectory });
  delete process.env.THUMBGATE_ENFORCEMENT;
  assert.equal(await check('git status'), undefined);
  assert.equal(await check('echo hello > "' + path.join(workingDirectory, 'marker') + '"'), undefined);
  assert.match((await check('false && npm publish')).block, /approval/);
  const denied = await check('false && git reset --hard');
  assert.match(denied.block, /policy/);
  const synthetic = ['sk', 'x'.repeat(24)].join('-');
  assert.deepEqual(await check('echo ' + synthetic), denied);
  process.env.THUMBGATE_ENFORCEMENT = 'warn';
  assert.equal(await check('false && npm publish'), undefined);
  assert.deepEqual(await check('false && git reset --hard'), denied);
  assert.deepEqual(fs.readdirSync(workingDirectory), []);
  assert.equal(process.cwd(), cwd);
});

test('malformed commands or missing workspace refuse before launching a worker', async () => {
  const { createReviewer } = await extension;
  let starts = 0;
  const review = createReviewer(() => { starts++; });
  for (const stop of [true, false, undefined]) {
    assert.equal(await review({ tool: 'terminal', input: { shell_id: 'one', stop } }, ctx), undefined);
  }
  for (const input of [{ shell_id: 'one', input: 'text' }, { command: 'echo', stop: 'no' }, { command: 'echo', input: 'text' }, { shell_id: '', stop: true }]) {
    assert.ok((await review({ tool: 'terminal', input }, ctx)).block);
  }
  for (const command of [undefined, [], ' ', 'a\0b', 'x'.repeat(65537)]) {
    assert.ok((await review(terminal(command), ctx)).block);
  }
  for (const workingDirectory of [undefined, '.', 'relative/path', '/tmp/\0']) {
    assert.ok((await review(terminal('echo hello'), { workingDirectory })).block);
  }
  assert.equal(starts, 0);
});

test('only command and workspace reach the worker, only fixed messages reach Delta', async () => {
  const { createReviewer } = await extension;
  const command = 'echo private-marker';
  for (const [event, value] of [
    ['message', 'deny'], ['message', 'ask'], ['message', 'unknown'],
    ['message', { decision: 'allow', reason: command }],
    ['error', new Error(command)], ['messageerror', command], ['exit', 1], ['timeout'],
  ]) {
    let data;
    let stopped = false;
    const review = createReviewer(input => {
      data = input;
      const worker = new EventEmitter();
      worker.terminate = async () => { stopped = true; };
      if (event !== 'timeout') queueMicrotask(() => worker.emit(event, value));
      return worker;
    }, 10);
    const call = { tool: 'terminal', input: { command, cwd: 'fake', other: 'extra' } };
    const result = await review(call, ctx);
    assert.deepEqual(data, { command, cwd: ctx.workingDirectory });
    assert.deepEqual(Object.keys(result), ['block']);
    assert.doesNotMatch(result.block, /private-marker/);
    assert.equal(stopped, true);
  }
  const broken = createReviewer(() => { throw new Error(command); });
  assert.doesNotMatch((await broken(terminal(command), ctx)).block, /private-marker/);
});
