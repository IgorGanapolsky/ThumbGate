'use strict';

// `thumbgate init` ends with a Day-1 demo block and a first 👍/👎 question on a real
// terminal, and stays silent, fast and unchanged for pipes, CI, --json, --quiet and --no-demo.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'cli.js');
const day1 = require('../scripts/activation-quickstart');

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const tty = () => ({ isTTY: true });

function cleanEnv(home, extra = {}) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_API_URL: 'http://127.0.0.1:1', ...extra };
  for (const k of ['CI', 'GITHUB_ACTIONS', 'PWD', 'INIT_CWD', 'CLAUDE_PROJECT_DIR', 'THUMBGATE_PROJECT_DIR', 'THUMBGATE_FEEDBACK_DIR']) delete env[k];
  for (const [k, v] of Object.entries(extra)) { if (v === undefined) delete env[k]; else env[k] = v; }
  return env;
}

function readFeedback(dir) {
  const file = path.join(dir, '.thumbgate', 'feedback-log.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

// Run the CLI under a pseudo-terminal (python3 pty), answering the Day-1 question with `answer`.
function runInPty(args, { cwd, env, answer = '' }) {
  const driver = [
    'import os, pty, sys, time, select, json',
    'cfg = json.loads(sys.argv[1])',
    'pid, fd = pty.fork()',
    'if pid == 0:',
    '    os.chdir(cfg["cwd"]); os.execvpe(cfg["cmd"][0], cfg["cmd"], cfg["env"])',
    'out = b""; start = time.time(); answered = False; memory = False; pro = False',
    'while time.time() - start < 40:',
    '    r, _, _ = select.select([fd], [], [], 0.2)',
    '    if r:',
    '        try: data = os.read(fd, 65536)',
    '        except OSError: data = b""',
    '        out += data',
    '        if not answered and b"Your first feedback" in out:',
    '            time.sleep(0.1); os.write(fd, cfg["answer"].encode() + b"\\n"); answered = True',
    '        if not pro and b"One question from the person who built ThumbGate" in out and out.rstrip().endswith(b">"):',
    '            time.sleep(0.1); os.write(fd, b"\\n"); pro = True',
    '    try: wpid, status = os.waitpid(pid, os.WNOHANG)',
    '    except ChildProcessError: wpid, status = pid, 0',
    '    if wpid:',
    '        import fcntl',
    '        fl = fcntl.fcntl(fd, fcntl.F_GETFL); fcntl.fcntl(fd, fcntl.F_SETFL, fl | os.O_NONBLOCK)',
    '        while True:',
    '            r, _, _ = select.select([fd], [], [], 0.2)',
    '            if not r: break',
    '            try: data = os.read(fd, 65536)',
    '            except OSError: break',
    '            if not data: break',
    '            out += data',
    '        code = os.waitstatus_to_exitcode(status)',
    '        sys.stdout.write(json.dumps({"status": code, "out": out.decode("utf8", "replace"), "answered": answered}))',
    '        break',
    'else:',
    '    os.kill(pid, 9)',
    '    sys.stdout.write(json.dumps({"status": "timeout", "out": out.decode("utf8", "replace"), "answered": answered}))',
  ].join('\n');
  const res = spawnSync('python3', ['-c', driver, JSON.stringify({ cwd, env, answer, cmd: [process.execPath, CLI, ...args] })], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout);
}

const hasPython = spawnSync('python3', ['-c', 'import pty'], { encoding: 'utf8' }).status === 0;

test('skip reasons: pipes, CI, --json, --quiet, --no-demo, dry-run, wire-hooks and help never prompt', () => {
  const base = { env: {}, stdin: tty(), stdout: tty() };
  assert.equal(day1.day1SkipReason(base), null);
  assert.equal(day1.day1SkipReason({ ...base, stdin: {} }), 'not_tty');
  assert.equal(day1.day1SkipReason({ ...base, stdout: { isTTY: false } }), 'not_tty');
  assert.equal(day1.day1SkipReason({ ...base, env: { CI: 'true' } }), 'ci');
  assert.equal(day1.day1SkipReason({ ...base, env: { GITHUB_ACTIONS: 'true' } }), 'ci');
  assert.equal(day1.day1SkipReason({ ...base, args: { json: true } }), 'json');
  assert.equal(day1.day1SkipReason({ ...base, args: { quiet: true } }), 'quiet');
  assert.equal(day1.day1SkipReason({ ...base, args: { 'no-demo': true } }), 'no_demo');
  assert.equal(day1.day1SkipReason({ ...base, env: { THUMBGATE_NO_DEMO: '1' } }), 'no_demo');
  assert.equal(day1.day1SkipReason({ ...base, args: { 'dry-run': true } }), 'dry_run');
  assert.equal(day1.day1SkipReason({ ...base, args: { 'wire-hooks': true } }), 'wire_hooks');
  assert.equal(day1.day1SkipReason({ ...base, args: { help: true } }), 'help');
});

test('parseThumb accepts thumbs up/down spellings and treats anything else as a skip', () => {
  for (const a of ['u', 'U', 'up', '👍', 'thumbs up']) assert.equal(day1.parseThumb(a), 'up', a);
  for (const a of ['d', 'down', '👎', 'thumbs-down']) assert.equal(day1.parseThumb(a), 'down', a);
  for (const a of ['', '  ', 'n', 'yes', 'later']) assert.equal(day1.parseThumb(a), null, a);
});

test('interactive Day-1 flow shows the demo block, records the thumbs-down and sends a telemetry event', async () => {
  const home = tmp('tg-day1-home-');
  const cwd = tmp('tg-day1-proj-');
  const prevCwd = process.cwd();
  const lines = [];
  const events = [];
  const recorded = [];
  process.chdir(cwd);
  try {
    const result = await day1.maybeRunInitDay1Feedback({
      args: {}, env: cleanEnv(home), stdin: tty(),
      stdout: { isTTY: true, write: (s) => { lines.push(s); return true; } },
      runDemo: async (out) => { out('Demo: ThumbGate blocked "rm -rf node_modules"'); return { blocked: true }; },
      prompt: async () => 'd',
      recordFeedback: async (signal) => { recorded.push(signal); return { accepted: true }; },
      trackEvent: (name, props) => events.push({ name, props }),
    });
    assert.deepEqual(result, { ran: true, blocked: true, signal: 'down', recorded: true });
    assert.deepEqual(recorded, ['down']);
    assert.match(lines.join(''), /Demo: ThumbGate blocked/);
    assert.equal(events.length, 1);
    assert.equal(events[0].name, 'cli_init_day1_feedback');
    assert.equal(events[0].props.signal, 'down');

    // Answered once: a later re-init on the same install does not ask again.
    const again = await day1.maybeRunInitDay1Feedback({
      args: {}, env: cleanEnv(home), stdin: tty(), stdout: { isTTY: true, write: () => true },
      prompt: async () => { throw new Error('must not prompt twice'); },
    });
    assert.deepEqual(again, { ran: false, reason: 'already_answered' });
  } finally {
    process.chdir(prevCwd);
  }
});

test('interactive Day-1 flow: Enter skips without recording feedback', async () => {
  const home = tmp('tg-day1-home-');
  const cwd = tmp('tg-day1-proj-');
  const prevCwd = process.cwd();
  let recordedCalls = 0;
  process.chdir(cwd);
  try {
    const result = await day1.maybeRunInitDay1Feedback({
      args: {}, env: cleanEnv(home), stdin: tty(), stdout: { isTTY: true, write: () => true },
      runDemo: async () => ({ blocked: true }),
      prompt: async () => '',
      recordFeedback: async () => { recordedCalls++; return { accepted: true }; },
      trackEvent: () => {},
    });
    assert.equal(result.signal, null);
    assert.equal(result.recorded, false);
    assert.equal(recordedCalls, 0);
  } finally {
    process.chdir(prevCwd);
  }
});

test('non-TTY init prints no Day-1 prompt and writes no feedback', () => {
  const dir = tmp('tg-day1-pipe-');
  const home = tmp('tg-day1-home-');
  const res = spawnSync(process.execPath, [CLI, 'init'], { cwd: dir, env: cleanEnv(home), encoding: 'utf8', timeout: 60_000 });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /thumbgate quickstart/);
  assert.doesNotMatch(res.stdout, /npx thumbgate/, 'init names the installed command, not npx');
  assert.doesNotMatch(res.stdout, /Your first feedback|Day-1 demo/);
  assert.equal(readFeedback(dir).length, 0);
});

test('interactive init runs the Day-1 demo block and saves the first 👍 to the project feedback log', { skip: !hasPython && 'python3 pty unavailable' }, () => {
  const dir = tmp('tg-day1-pty-');
  const home = tmp('tg-day1-home-');
  const res = runInPty(['init'], { cwd: dir, env: cleanEnv(home), answer: 'u' });
  assert.equal(res.status, 0, res.out);
  assert.equal(res.answered, true, res.out);
  assert.match(res.out, /Day-1 demo/);
  assert.match(res.out, /Demo: ThumbGate blocked "rm -rf node_modules"/);
  assert.match(res.out, /Saved your 👍/);
  const entries = readFeedback(dir);
  assert.equal(entries.length, 1, JSON.stringify(entries));
  assert.equal(entries[0].signal, 'positive');
  assert.ok(entries[0].tags.includes('day1'));
});

test('interactive init with --no-demo skips the Day-1 demo and prompt', { skip: !hasPython && 'python3 pty unavailable' }, () => {
  const dir = tmp('tg-day1-pty-');
  const home = tmp('tg-day1-home-');
  const res = runInPty(['init', '--no-demo'], { cwd: dir, env: cleanEnv(home), answer: 'u' });
  assert.equal(res.status, 0, res.out);
  assert.doesNotMatch(res.out, /Your first feedback|Day-1 demo/);
  assert.equal(readFeedback(dir).length, 0);
});

test('init --help documents --no-demo', () => {
  const dir = tmp('tg-day1-help-');
  const res = spawnSync(process.execPath, [CLI, 'init', '--help'], { cwd: dir, env: cleanEnv(tmp('tg-day1-home-')), encoding: 'utf8', timeout: 60_000 });
  assert.equal(res.status, 0);
  assert.match(res.stdout, /--no-demo/);
});
