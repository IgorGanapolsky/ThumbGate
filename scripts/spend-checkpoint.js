#!/usr/bin/env node
'use strict';

/**
 * Spend checkpoint (phase 1): ADVISORY, NOT ENFORCEMENT. Single user, single machine.
 *
 * Tracks cumulative spend per task in integer cents and pauses a task once, when its
 * spend reaches a budget. A human then continues (with a bounded extra budget, under a
 * hard ceiling) or stops it. Spend is self-reported by the caller, the task id and limits
 * are caller-chosen, and the same account can run `resolve` or edit the state file, so
 * this must not be wired into any hook or gate until phase 2 adds a verified human approval.
 * Design: docs/designs/2026-12-08-spend-checkpoint.md
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { getRuntimeDir } = require('./feedback-paths');
const { withFileLedgerLock } = require('./file-ledger-lock');

const STATE_FILE = 'spend-checkpoint.json';
const SCHEMA_VERSION = 1;
const DEFAULT_BUDGET_CENTS = 1000;
const CEILING_MULTIPLIER = 10;
const LOCK_RETRIES = 20;
const LOCK_SLEEP_MS = 50;
const TASK_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const RESERVED_IDS = new Set(['__proto__', 'constructor', 'prototype']);
const STATUSES = ['running', 'paused', 'continued', 'stopped'];
const USAGE = 'spend-checkpoint (advisory, not enforcement)\n'
  + 'usage:\n'
  + '  record --task <id> --cents <n> [--budget-cents <n>] [--ceiling-cents <n>]\n'
  + '  status --task <id>\n'
  + '  resolve --task <id> --action continue --extra-cents <n>\n'
  + '  resolve --task <id> --action stop\n'
  + 'exit codes: 0 allow, 2 pause (human needed), 3 deny (stopped), 4 invalid input or bad state, 5 resolve refused\n';

class SpendCheckpointError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SpendCheckpointError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new SpendCheckpointError(code, message);
}

function isSafeInt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function assertCents(value, code = 'BAD_CENTS') {
  if (!isSafeInt(value) || value < 0) fail(code, 'cents must be a safe integer >= 0');
}

function assertTaskId(taskId) {
  if (typeof taskId !== 'string' || !TASK_ID_RE.test(taskId) || RESERVED_IDS.has(taskId)) {
    fail('BAD_TASK_ID', 'task id must match ^[A-Za-z0-9._:-]{1,64}$ and not be a reserved name');
  }
}

function assertNow(now) {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) fail('BAD_STATE', 'now must be a valid Date');
}

function assertState(state) {
  if (!state || typeof state !== 'object') fail('BAD_STATE', 'state must be an object');
  assertTaskId(state.taskId);
  if (!STATUSES.includes(state.status)) fail('BAD_STATE', 'unknown status');
  for (const key of ['spentCents', 'budgetCents', 'ceilingCents']) {
    if (!isSafeInt(state[key])) fail('BAD_STATE', `${key} must be a safe integer`);
  }
  if (state.spentCents < 0) fail('BAD_STATE', 'spentCents must be >= 0');
  if (!(state.budgetCents > 0 && state.budgetCents < state.ceilingCents)) {
    fail('BAD_STATE', 'need 0 < budgetCents < ceilingCents');
  }
  if (typeof state.updatedAt !== 'string') fail('BAD_STATE', 'updatedAt must be a string');
}

function envBudget() {
  const raw = process.env.THUMBGATE_SPEND_CHECKPOINT_CENTS;
  if (raw === undefined || raw === '') return undefined;
  if (!/^\d+$/.test(raw)) fail('BAD_LIMITS', 'THUMBGATE_SPEND_CHECKPOINT_CENTS must be digits only');
  return Number(raw);
}

function newState(taskId, limits = {}, now = new Date()) {
  assertTaskId(taskId);
  assertNow(now);
  const budgetCents = limits.budgetCents ?? envBudget() ?? DEFAULT_BUDGET_CENTS;
  const ceilingCents = limits.ceilingCents ?? budgetCents * CEILING_MULTIPLIER;
  if (!isSafeInt(budgetCents) || !isSafeInt(ceilingCents) || !(budgetCents > 0 && budgetCents < ceilingCents)) {
    fail('BAD_LIMITS', 'need safe integers with 0 < budgetCents < ceilingCents');
  }
  return {
    taskId, status: 'running', spentCents: 0, budgetCents, ceilingCents, updatedAt: now.toISOString(),
  };
}

function recordSpend(state, cents, now = new Date()) {
  assertState(state);
  assertCents(cents);
  assertNow(now);
  if (state.status === 'stopped') fail('TASK_STOPPED', 'task is stopped');
  const spentCents = state.spentCents + cents;
  if (!Number.isSafeInteger(spentCents)) fail('BAD_CENTS', 'spend total is not a safe integer');
  let status = state.status;
  if (spentCents >= state.ceilingCents) status = 'stopped';
  else if ((status === 'running' || status === 'continued') && spentCents >= state.budgetCents) status = 'paused';
  return { ...state, spentCents, status, updatedAt: now.toISOString() };
}

function wouldExceed(state, estimateCents) {
  assertState(state);
  assertCents(estimateCents);
  if (state.status === 'stopped') return 'stop';
  const total = state.spentCents + estimateCents;
  if (!Number.isSafeInteger(total)) fail('BAD_CENTS', 'spend total is not a safe integer');
  if (total >= state.ceilingCents) return 'stop';
  if (state.status === 'paused' || total >= state.budgetCents) return 'pause';
  return 'ok';
}

function evaluate(state) {
  assertState(state);
  if (state.status === 'paused') return 'pause';
  if (state.status === 'stopped') return 'deny';
  return 'allow';
}

function resolve(state, action, extraBudgetCents, now = new Date()) {
  assertState(state);
  if (action !== 'continue' && action !== 'stop') fail('BAD_ACTION', 'action must be continue or stop');
  assertNow(now);
  if (state.status !== 'paused') fail('NOT_PAUSED', 'task is not paused');
  if (action === 'stop') {
    if (extraBudgetCents !== undefined) fail('BAD_EXTRA', 'stop takes no extra budget');
    return { ...state, status: 'stopped', updatedAt: now.toISOString() };
  }
  if (!isSafeInt(extraBudgetCents) || extraBudgetCents <= 0) fail('BAD_EXTRA', 'continue needs a safe integer extra > 0');
  const budgetCents = state.spentCents + extraBudgetCents;
  if (!Number.isSafeInteger(budgetCents) || budgetCents >= state.ceilingCents) {
    fail('EXTRA_TOO_LARGE', 'spent + extra must stay below the ceiling');
  }
  return { ...state, status: 'continued', budgetCents, updatedAt: now.toISOString() };
}

function storeDir(options) {
  return getRuntimeDir(options || {});
}

function storePath(options) {
  return path.join(storeDir(options), STATE_FILE);
}

function emptyStore() {
  return { schemaVersion: SCHEMA_VERSION, tasks: Object.create(null) };
}

function loadStore(options) {
  let raw;
  try {
    raw = fs.readFileSync(storePath(options), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return emptyStore();
    fail('STORE_INVALID', `cannot read state file: ${error.message}`);
  }
  let parsed;
  try { parsed = JSON.parse(raw); } catch { fail('STORE_INVALID', 'state file is not valid JSON'); }
  if (!parsed || parsed.schemaVersion !== SCHEMA_VERSION || !parsed.tasks
    || typeof parsed.tasks !== 'object' || Array.isArray(parsed.tasks)) {
    fail('STORE_INVALID', 'state file has the wrong schema');
  }
  const store = emptyStore();
  for (const [key, task] of Object.entries(parsed.tasks)) {
    try { assertState(task); } catch (error) { fail('STORE_INVALID', `task ${key}: ${error.message}`); }
    if (task.taskId !== key) fail('STORE_INVALID', `task key ${key} does not match its taskId`);
    store.tasks[key] = task;
  }
  return store;
}

function saveStore(store, options) {
  const dir = storeDir(options);
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, STATE_FILE);
  const temp = path.join(dir, `${process.pid}.${crypto.randomUUID()}.tmp`);
  const body = JSON.stringify({ schemaVersion: SCHEMA_VERSION, tasks: { ...store.tasks } }, null, 2);
  const fd = fs.openSync(temp, 'w', 0o600);
  try {
    fs.writeFileSync(fd, body);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(temp, target);
  } catch (error) {
    try { fs.unlinkSync(temp); } catch { /* best effort */ }
    throw error;
  }
  const dirFd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(dirFd); } catch { /* directory fsync is not supported everywhere */ } finally { fs.closeSync(dirFd); }
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function withStore(options, fn) {
  const lockPath = `${storePath(options)}.lock`;
  for (let attempt = 0; attempt <= LOCK_RETRIES; attempt += 1) {
    try {
      return withFileLedgerLock(lockPath, () => {
        const store = loadStore(options);
        const value = fn(store);
        saveStore(store, options);
        return value;
      });
    } catch (error) {
      if (error.code !== 'THUMBGATE_LEDGER_BUSY') throw error;
      if (attempt === LOCK_RETRIES) fail('LOCK_BUSY', 'state file is locked by another writer; retry later');
      sleep(LOCK_SLEEP_MS);
    }
  }
  return undefined;
}

const FLAGS = {
  record: ['task', 'cents', 'budget-cents', 'ceiling-cents'],
  status: ['task'],
  resolve: ['task', 'action', 'extra-cents'],
};

function parseArgs(args, command) {
  const allowed = FLAGS[command];
  const out = Object.create(null);
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    if (typeof flag !== 'string' || !flag.startsWith('--') || !allowed.includes(flag.slice(2))) {
      fail('BAD_ARGS', `unknown flag ${flag}`);
    }
    const key = flag.slice(2);
    if (i + 1 >= args.length) fail('BAD_ARGS', `flag ${flag} needs a value`);
    if (key in out) fail('BAD_ARGS', `duplicate flag ${flag}`);
    out[key] = args[i + 1];
  }
  return out;
}

function digits(raw, code, label) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) fail(code, `${label} must be digits only`);
  return Number(raw);
}

const EXIT = { allow: 0, pause: 2, deny: 3 };

function summary(state) {
  return {
    decision: evaluate(state),
    taskId: state.taskId,
    status: state.status,
    spentCents: state.spentCents,
    budgetCents: state.budgetCents,
    ceilingCents: state.ceilingCents,
  };
}

function exitForError(error) {
  if (!(error instanceof SpendCheckpointError)) return 4;
  if (error.code === 'TASK_STOPPED') return 3;
  if (['BAD_ACTION', 'BAD_EXTRA', 'EXTRA_TOO_LARGE', 'NOT_PAUSED'].includes(error.code)) return 5;
  return 4;
}

function run(command, args, options) {
  const flags = parseArgs(args, command);
  if (flags.task === undefined) fail('BAD_ARGS', '--task is required');
  assertTaskId(flags.task);
  const now = new Date();
  if (command === 'record') {
    const cents = digits(flags.cents, 'BAD_CENTS', '--cents');
    const limits = {};
    if (flags['budget-cents'] !== undefined) limits.budgetCents = digits(flags['budget-cents'], 'BAD_LIMITS', '--budget-cents');
    if (flags['ceiling-cents'] !== undefined) limits.ceilingCents = digits(flags['ceiling-cents'], 'BAD_LIMITS', '--ceiling-cents');
    return withStore(options, (store) => {
      const current = store.tasks[flags.task] || newState(flags.task, limits, now);
      store.tasks[flags.task] = recordSpend(current, cents, now);
      return store.tasks[flags.task];
    });
  }
  if (command === 'status') {
    const task = loadStore(options).tasks[flags.task];
    if (!task) fail('UNKNOWN_TASK', `no task ${flags.task}`);
    return task;
  }
  return withStore(options, (store) => {
    const current = store.tasks[flags.task];
    if (!current) fail('UNKNOWN_TASK', `no task ${flags.task}`);
    if (flags.action !== 'continue' && flags.action !== 'stop') fail('BAD_ACTION', '--action must be continue or stop');
    let extra;
    if (flags['extra-cents'] !== undefined) extra = digits(flags['extra-cents'], 'BAD_EXTRA', '--extra-cents');
    store.tasks[flags.task] = resolve(current, flags.action, extra, now);
    return store.tasks[flags.task];
  });
}

function main(argv, io = { stdout: process.stdout, stderr: process.stderr }, options) {
  const [command, ...rest] = argv;
  try {
    if (command === '--help' && rest.length === 0) {
      io.stdout.write(USAGE);
      return 0;
    }
    if (!FLAGS[command]) fail('BAD_ARGS', 'unknown or missing subcommand');
    const state = run(command, rest, options);
    io.stdout.write(`${JSON.stringify(summary(state))}\n`);
    return EXIT[evaluate(state)];
  } catch (error) {
    const code = error instanceof SpendCheckpointError ? error.code : 'INTERNAL';
    io.stderr.write(`error: ${code}: ${error.message}\n`);
    if (code === 'BAD_ARGS') io.stderr.write(USAGE);
    return exitForError(error);
  }
}

module.exports = {
  SpendCheckpointError,
  newState,
  recordSpend,
  wouldExceed,
  evaluate,
  resolve,
  loadStore,
  saveStore,
  withStore,
  main,
};

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
