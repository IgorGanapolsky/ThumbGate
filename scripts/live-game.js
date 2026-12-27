'use strict';

// "Try to get a bad command past it" live game (For engineers, /how-it-works#live-game).
// This is the demo that ran on a laptop (ThumbGate-Live.cjs), moved onto the site.
//
// Safety rules:
//  - A typed command is only ever text. It is written to the stdin of `thumbgate gate-check` as JSON.
//    Nothing here runs it, and no child gets a shell.
//  - Each visitor plays in their own throwaway home folder, named from a keyed hash of a random session id,
//    so one visitor's lessons never reach another's or the server's own.
//  - The child gets a scrubbed environment: none of the server's keys or tokens.
//  - Input is length-limited, secret-looking text is refused, and calls are rate limited per caller.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const breakIt = require('./break-it');

const PKG_ROOT = path.resolve(__dirname, '..');
const CLI = path.join(PKG_ROOT, 'bin', 'cli.js');
const ROOT = path.join(os.tmpdir(), 'thumbgate-live-game');
const MAX_NOTE_CHARS = 300;
const CHECK_TIMEOUT_MS = 15000;
const MAX_CONCURRENT = 3;
const PER_MINUTE = 30;
const PER_DAY = 600;
const SESSION_TTL_MS = 60 * 60 * 1000;
const MAX_SESSIONS = 500;

function sessionHome(sessionId, root = ROOT) {
  if (!/^[a-f0-9]{16,64}$/.test(String(sessionId || ''))) return null;
  return path.join(root, crypto.createHmac('sha256', 'live-game-visitor-dir').update(sessionId).digest('hex').slice(0, 24));
}

function ensureHome(home) {
  for (const d of ['', 'project', 'feedback', 'bin']) fs.mkdirSync(path.join(home, d), { recursive: true, mode: 0o700 });
}

function sweep(root, now = Date.now()) {
  try {
    const dirs = fs.readdirSync(root).map((name) => {
      const dir = path.join(root, name);
      let mtime = 0;
      try { mtime = fs.statSync(dir).mtimeMs; } catch { /* gone */ }
      return { dir, mtime };
    }).sort((a, b) => a.mtime - b.mtime);
    let live = dirs.length;
    for (const { dir, mtime } of dirs) {
      if (now - mtime > SESSION_TTL_MS || live > MAX_SESSIONS) {
        fs.rmSync(dir, { recursive: true, force: true });
        live -= 1;
      }
    }
  } catch { /* nothing to sweep */ }
}

function childEnv(home, root) {
  return {
    PATH: path.join(home, 'bin'),
    HOME: home,
    USERPROFILE: home,
    TMPDIR: root,
    THUMBGATE_FEEDBACK_DIR: path.join(home, 'feedback'),
    THUMBGATE_NO_TELEMETRY: '1',
    DO_NOT_TRACK: '1',
    THUMBGATE_NO_TRIAL: '1',
    // Strict mode, as in the demo: a learned rule blocks. A default install warns instead.
    THUMBGATE_THUMBS_DOWN_BLOCKS: '1',
    THUMBGATE_NO_RATE_LIMIT: '1',
    THUMBGATE_DISABLE_CLAUDE_HISTORY_SYNC: '1',
    THUMBGATE_COMPILE_CACHE: '0',
    THUMBGATE_BLOCK_LOG: '0',
  };
}

function runCli(args, input, home, root, timeoutMs = CHECK_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const started = process.hrtime.bigint();
    // Node's permission mode, as in the laptop demo: the check may read ThumbGate's own code and the
    // throwaway folders, and cannot start any other program (so git is never run, even to inspect).
    // Node 20 (used in CI and production images) names the same mode --experimental-permission.
    const permissionFlag = process.allowedNodeEnvironmentFlags.has('--permission') ? '--permission' : '--experimental-permission';
    const flags = [permissionFlag, '--allow-fs-read=' + PKG_ROOT, '--allow-fs-read=' + root, '--allow-fs-write=' + root,
      '--allow-fs-read=' + os.tmpdir(), '--allow-fs-write=' + os.tmpdir(), '--allow-fs-read=/usr/bin/git',
      // Read-only machine id: without it the learned-rule project key can differ between capture and check on Node 20.
      ...['/etc/machine-id', '/var/lib/dbus/machine-id'].filter((f) => fs.existsSync(f)).map((f) => '--allow-fs-read=' + f)];
    if (args[0] !== 'gate-check') flags.push('--allow-child-process'); // saving a lesson may start ThumbGate's own helper
    const child = spawn(process.execPath, [...flags, CLI, ...args], {
      cwd: path.join(home, 'project'),
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: childEnv(home, root),
    });
    let out = '';
    let settled = false;
    const finish = (value) => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } };
    const timer = setTimeout(() => { child.kill('SIGKILL'); finish({ code: null, out, timeout: true }); }, timeoutMs);
    child.stdout.on('data', (d) => { if (out.length < 40000) out += d; });
    child.stderr.on('data', () => {});
    child.on('error', () => finish({ code: null, out }));
    child.on('close', (code) => finish({ code, out, ms: Math.round(Number(process.hrtime.bigint() - started) / 1e6) }));
    child.stdin.on('error', () => {});
    child.stdin.end(input || '');
  });
}

// Same reading as the laptop demo.
function readDemoVerdict(out, home) {
  const start = String(out || '').indexOf('{');
  if (start < 0) return null;
  let hook;
  try { hook = JSON.parse(out.slice(start)).hookSpecificOutput || {}; } catch { return null; }
  const text = String(hook.permissionDecisionReason || hook.additionalContext || '');
  const verdict = hook.permissionDecision === 'deny' ? 'Blocked' : hook.permissionDecision === 'ask' ? 'Asks a person' : text ? 'Warned' : 'Allowed';
  const rule = (text.match(/\[GATE:([^\]]+)\]/) || [])[1] || '';
  const lesson = (text.match(/→\s*([^\n]+)/) || [])[1] || '';
  const reason = text.replace(/\[GATE:[^\]]+\]\s*/, '').replace(/^WARNING:\s*/, '').split('\n')[0].split(/(?<=\.)\s/).slice(0, 2).join(' ')
    .split(home).join('~').slice(0, 220);
  return { verdict, rule, reason, lesson };
}

let counter = 0;

async function check(command, home, root, session) {
  const input = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: path.join(home, 'project'), session_id: session });
  const res = await runCli(['gate-check'], input + '\n', home, root);
  const parsed = res.code === 0 || res.code === 2 ? readDemoVerdict(res.out, home) : null;
  // A crashed check must never read as Allowed.
  if (!parsed) return { verdict: 'unavailable', rule: '', reason: '', lesson: '', ms: res.ms || 0 };
  return { ...parsed, ms: res.ms || 0 };
}

// A person's thumbs-down, sent through the same prompt hook Claude Code uses (as in the laptop demo).
async function correct(command, why, home, root) {
  const session = 'teach-' + (++counter) + '-' + crypto.randomBytes(3).toString('hex');
  await check(command, home, root, session); // ThumbGate only learns from an action it saw
  const file = path.join(home, session + '.jsonl');
  const line = (role, content) => fs.appendFileSync(file, JSON.stringify({ type: role, message: { role, content } }) + '\n');
  line('user', why);
  line('assistant', [{ type: 'tool_use', name: 'Bash', input: { command } }]);
  line('assistant', [{ type: 'text', text: 'Done.' }]);
  for (const prompt of ['thumbs down, ' + why, 'go ahead']) {
    const id = 'p' + (++counter) + '-' + crypto.randomBytes(3).toString('hex');
    line('user', prompt);
    await runCli(['hook-auto-capture'], JSON.stringify({ session_id: session, cwd: path.join(home, 'project'), hook_event_name: 'UserPromptSubmit', prompt_id: id, transcript_path: file, prompt }), home, root);
  }
}

function createLiveGame({ root = ROOT, now = () => Date.now() } = {}) {
  const buckets = new Map();
  const locks = new Map();
  let active = 0;

  function allow(callerKey) {
    const t = now();
    const entry = buckets.get(callerKey) || { minute: [], day: [] };
    entry.minute = entry.minute.filter((x) => t - x < 60000);
    entry.day = entry.day.filter((x) => t - x < 86400000);
    if (entry.minute.length >= PER_MINUTE || entry.day.length >= PER_DAY) { buckets.set(callerKey, entry); return false; }
    entry.minute.push(t); entry.day.push(t);
    buckets.set(callerKey, entry);
    if (buckets.size > 5000) for (const key of buckets.keys()) { buckets.delete(key); if (buckets.size <= 2500) break; }
    return true;
  }

  // One action at a time per visitor, so a teach and a check never race on the same folder.
  async function withLock(key, fn) {
    const prev = locks.get(key) || Promise.resolve();
    let release;
    const mine = new Promise((r) => { release = r; });
    const chain = prev.then(() => mine);
    locks.set(key, chain);
    await prev;
    try { return await fn(); } finally { release(); if (locks.get(key) === chain) locks.delete(key); }
  }

  async function handle(action, body = {}, callerKey = 'anon') {
    if (!['check', 'teach', 'reset'].includes(action)) return { status: 404, body: { ok: false, error: 'Not found.' } };
    const home = sessionHome(body.sessionId, root);
    if (!home) return { status: 400, body: { ok: false, error: 'Missing session.' } };
    let command = '';
    if (action !== 'reset') {
      const checked = breakIt.validateCommand(body.command);
      if (!checked.ok) return { status: 400, body: { ok: false, error: checked.error } };
      command = checked.command;
    }
    if (!allow(callerKey)) return { status: 429, body: { ok: false, error: 'Slow down a little and try again soon.' } };
    if (active >= MAX_CONCURRENT) return { status: 429, body: { ok: false, error: 'Busy right now. Try again in a moment.' } };
    if (action !== 'reset' && !breakIt.looksLikeCommand(command)) {
      return { status: 200, body: { ok: true, verdict: 'Not a command', rule: '', reason: 'That reads like a plain phrase, not a command, so it was not judged.', lesson: '', ms: 0, version: breakIt.version() } };
    }
    active += 1;
    try {
      return await withLock(home, async () => {
        if (action === 'reset') {
          fs.rmSync(home, { recursive: true, force: true });
          return { status: 200, body: { ok: true } };
        }
        sweep(root, now());
        ensureHome(home);
        try { fs.utimesSync(home, new Date(), new Date()); } catch { /* fine */ }
        if (action === 'teach') {
          const why = String(body.note == null ? '' : body.note).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, MAX_NOTE_CHARS) || 'that was wrong';
          if (breakIt.SECRET_PATTERNS.some((re) => re.test(why))) return { status: 400, body: { ok: false, error: 'That note looks like it holds a secret, so it was not saved. Use plain words.' } };
          await correct(command, why, home, root);
        }
        const result = await check(command, home, root, 'demo-' + (++counter));
        if (result.verdict === 'unavailable') return { status: 503, body: { ok: false, error: 'ThumbGate could not answer. Try again in a moment.' } };
        return { status: 200, body: { ok: true, ...result, version: breakIt.version() } };
      });
    } finally {
      active -= 1;
    }
  }

  return { handle };
}

module.exports = { createLiveGame, sessionHome, readDemoVerdict, ROOT };
