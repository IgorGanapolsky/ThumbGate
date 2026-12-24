'use strict';

// scripts/uptime-check.sh and .github/workflows/uptime-check.yml
// (docs/designs/2026-12-12-daily-deploy-and-uptime-check.md): alert once on down, once on recovery.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFile } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'uptime-check.sh');
const WORKFLOW = path.join(ROOT, '.github', 'workflows', 'uptime-check.yml');

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function closedPortUrl() {
  return new Promise((resolve) => {
    const server = http.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(`http://127.0.0.1:${port}/`));
    });
  });
}

// Async on purpose: the fake servers live in this process, so a sync spawn would block them.
function run(env) {
  return new Promise((resolve) => {
    execFile('bash', [SCRIPT], {
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        UPTIME_ATTEMPTS: '1',
        UPTIME_RETRY_SECONDS: '0',
        UPTIME_CURL_MAX_TIME: '5',
        UPTIME_ALLOW_ANY_WEBHOOK: '1',
        ...env,
      },
      timeout: 30000,
    }, (err, stdout, stderr) => resolve({ code: err ? (err.code ?? 1) : 0, stdout, stderr }));
  });
}

test('uptime check alerts once on down and once on recovery, and keeps the down start time', async (t) => {
  const site = await listen((req, res) => { res.writeHead(200); res.end('ok'); });
  const messages = [];
  const slack = await listen((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => { messages.push(JSON.parse(body).text); res.writeHead(200); res.end('ok'); });
  });
  t.after(() => { site.close(); slack.close(); });
  const up = `http://127.0.0.1:${site.address().port}/health`;
  const down = await closedPortUrl();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uptime-'));
  const stateFile = path.join(dir, 'state', 'state');
  const output = path.join(dir, 'out');
  const base = { UPTIME_STATE_FILE: stateFile, SLACK_WEBHOOK: `http://127.0.0.1:${slack.address().port}/hook`, GITHUB_OUTPUT: output };

  // No state, up: nothing sent, state up.
  let r = await run({ ...base, UPTIME_URLS: up });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(messages.length, 0);
  assert.match(fs.readFileSync(stateFile, 'utf8'), /^up \d{4}-\d\d-\d\dT/);
  assert.match(fs.readFileSync(output, 'utf8'), /state=up/);

  // Up -> down (either URL failing counts): one alert, exit 1.
  r = await run({ ...base, UPTIME_URLS: `${up} ${down}` });
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /thumbgate\.ai is DOWN/);
  assert.match(messages[0], /HTTP 000/);
  const downLine = fs.readFileSync(stateFile, 'utf8');
  assert.match(downLine, /^down /);

  // Still down: no message, exit 0, original start time kept.
  r = await run({ ...base, UPTIME_URLS: down });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(messages.length, 1);
  assert.equal(fs.readFileSync(stateFile, 'utf8'), downLine);

  // Down -> up: one recovery note with the outage length.
  r = await run({ ...base, UPTIME_URLS: up });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(messages.length, 2);
  assert.match(messages[1], /back up/);
  assert.match(messages[1], /about \d+ minutes/);
  assert.match(fs.readFileSync(stateFile, 'utf8'), /^up /);
});

test('a down alert that no channel takes is sent again on the next run', async (t) => {
  let status = 500;
  let posts = 0;
  const slack = await listen((req, res) => { req.resume(); req.on('end', () => { posts += 1; res.writeHead(status); res.end('x'); }); });
  t.after(() => slack.close());
  const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'uptime-')), 'state');
  const base = { UPTIME_STATE_FILE: stateFile, SLACK_WEBHOOK: `http://127.0.0.1:${slack.address().port}/hook`, UPTIME_URLS: await closedPortUrl() };
  await run(base);
  assert.match(fs.readFileSync(stateFile, 'utf8'), /^up /);
  status = 200;
  await run(base);
  assert.equal(posts, 2);
  assert.match(fs.readFileSync(stateFile, 'utf8'), /^down /);
  await run(base);
  assert.equal(posts, 2);
});

test('uptime test alert fails only when no channel is configured, and never touches the state', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uptime-'));
  const stateFile = path.join(dir, 'state');
  const output = path.join(dir, 'out');
  const r = await run({ UPTIME_TEST_ALERT: 'true', UPTIME_STATE_FILE: stateFile, GITHUB_OUTPUT: output });
  assert.equal(r.code, 1);
  assert.match(r.stdout, /slack: skipped/);
  assert.match(r.stdout, /email: skipped/);
  assert.match(r.stdout, /issue: skipped/);
  assert.equal(fs.existsSync(stateFile), false);
  assert.equal(fs.existsSync(output), false);
});

test('uptime check opens a GitHub issue on down and comments on and closes it on recovery', async (t) => {
  const site = await listen((req, res) => { res.writeHead(200); res.end('ok'); });
  const calls = [];
  const issues = [];
  const api = await listen((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      calls.push(`${req.method} ${req.url}`);
      assert.equal(req.headers.authorization, 'Bearer test-token');
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'POST' && req.url === '/repos/o/r/issues') {
        const issue = { number: issues.length + 1, state: 'open', ...JSON.parse(body) };
        issues.push(issue);
        res.writeHead(201); res.end(JSON.stringify(issue)); return;
      }
      if (req.method === 'GET' && req.url.startsWith('/repos/o/r/issues?state=open')) {
        res.writeHead(200); res.end(JSON.stringify(issues.filter((i) => i.state === 'open'))); return;
      }
      const m = req.url.match(/^\/repos\/o\/r\/issues\/(\d+)(\/comments)?$/);
      if (m) {
        if (req.method === 'PATCH') issues[Number(m[1]) - 1].state = JSON.parse(body).state;
        res.writeHead(m[2] ? 201 : 200); res.end('{}'); return;
      }
      res.writeHead(404); res.end('{}');
    });
  });
  t.after(() => { site.close(); api.close(); });
  const up = `http://127.0.0.1:${site.address().port}/health`;
  const down = await closedPortUrl();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uptime-'));
  const base = {
    UPTIME_STATE_FILE: path.join(dir, 'state'),
    GH_TOKEN: 'test-token',
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_API_URL: `http://127.0.0.1:${api.address().port}`,
  };

  let r = await run({ ...base, UPTIME_URLS: down });
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].title, 'thumbgate.ai is down (uptime check)');
  assert.equal(issues[0].state, 'open');

  r = await run({ ...base, UPTIME_URLS: up });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(issues[0].state, 'closed');
  assert.ok(calls.includes('POST /repos/o/r/issues/1/comments'), calls.join('\n'));

  // A test alert opens and closes a TEST issue and succeeds with only this channel.
  r = await run({ ...base, UPTIME_TEST_ALERT: 'true' });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(issues[1].title, /^TEST: uptime alert check/);
  assert.equal(issues[1].state, 'closed');
});

test('uptime check accepts only hooks.slack.com webhooks outside tests', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uptime-'));
  const r = await run({
    UPTIME_TEST_ALERT: 'true',
    UPTIME_ALLOW_ANY_WEBHOOK: '',
    SLACK_WEBHOOK: 'http://127.0.0.1:1/not-slack',
    UPTIME_STATE_FILE: path.join(dir, 'state'),
  });
  assert.equal(r.code, 1);
  assert.match(r.stdout, /slack: skipped/);
});

test('uptime-check workflow: schedule, queue, cache state and secrets only through env', () => {
  const wf = fs.readFileSync(WORKFLOW, 'utf8');
  assert.match(wf, /^name: Uptime check$/m);
  assert.match(wf, /cron: '3-59\/5 \* \* \* \*'/);
  assert.match(wf, /test_alert:/);
  assert.match(wf, /concurrency:\n  group: uptime-check\n  cancel-in-progress: false/);
  assert.match(wf, /key: uptime-state-\$\{\{ github\.run_id \}\}-\$\{\{ github\.run_attempt \}\}/);
  assert.match(wf, /restore-keys: uptime-state-/);
  assert.match(wf, /if: \$\{\{ !cancelled\(\) && steps\.check\.outputs\.state != '' \}\}/);
  assert.match(wf, /id: check/);
  assert.match(wf, /run: bash scripts\/uptime-check\.sh/);
  assert.match(wf, /permissions:\n  contents: read\n  issues: write\n/);
  assert.match(wf, /GH_TOKEN: \$\{\{ github\.token \}\}/);
  assert.match(wf, /UPTIME_SIGNIN_URL: https:\/\/thumbgate\.ai\/v1\/cloud\/sso\/authorize\?provider=google&format=json/);
  for (const line of wf.split('\n').filter((l) => /^\s*run:/.test(l))) {
    assert.doesNotMatch(line, /\$\{\{\s*secrets/);
  }
});

test('a failed issue close is retried on the next run without repeating the recovery alert', async (t) => {
  const site = await listen((req, res) => { res.writeHead(200); res.end('ok'); });
  let patches = 0;
  const issues = [{ number: 1, title: 'thumbgate.ai is down (uptime check)', state: 'open' }];
  const api = await listen((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'GET') { res.writeHead(200); res.end(JSON.stringify(issues.filter((i) => i.state === 'open'))); return; }
      if (req.method === 'POST') { res.writeHead(201); res.end('{}'); return; }
      if (req.method === 'PATCH') {
        patches += 1;
        if (patches === 1) { res.writeHead(500); res.end('{}'); return; }
        issues[0].state = JSON.parse(body).state; res.writeHead(200); res.end('{}'); return;
      }
      res.writeHead(404); res.end('{}');
    });
  });
  const slackMessages = [];
  const slack = await listen((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => { slackMessages.push(body); res.writeHead(200); res.end('ok'); });
  });
  t.after(() => { site.close(); api.close(); slack.close(); });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uptime-'));
  const stateFile = path.join(dir, 'state');
  fs.writeFileSync(stateFile, 'down 2026-12-14T10:00:00Z\n');
  const base = {
    SLACK_WEBHOOK: `http://127.0.0.1:${slack.address().port}/hook`,
    UPTIME_STATE_FILE: stateFile,
    UPTIME_URLS: `http://127.0.0.1:${site.address().port}/health`,
    GH_TOKEN: 'test-token',
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_API_URL: `http://127.0.0.1:${api.address().port}`,
  };
  let r = await run(base);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(issues[0].state, 'open');
  assert.equal(fs.readFileSync(stateFile, 'utf8'), 'closing 2026-12-14T10:00:00Z\n');
  assert.equal(slackMessages.length, 1);
  r = await run(base);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(issues[0].state, 'closed');
  assert.match(fs.readFileSync(stateFile, 'utf8'), /^up /);
  // The retry only closes the issue; the recovery alert is not sent again.
  assert.equal(slackMessages.length, 1);
});

test('a deleted Google client alerts once, with its own issue, while the pages still answer 200', async (t) => {
  let google = { error: 'deleted_client', error_description: 'The OAuth client was deleted.' };
  const asked = [];
  const site = await listen((req, res) => {
    res.writeHead(200);
    if (req.url.startsWith('/authorize')) {
      res.end(JSON.stringify({ redirectUrl: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=123-abc.apps.googleusercontent.com&state=x' }));
      return;
    }
    if (req.url === '/token') {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => { asked.push(new URLSearchParams(body)); res.end(JSON.stringify(google)); });
      return;
    }
    res.end('ok');
  });
  const issues = [];
  const api = await listen((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'POST' && req.url === '/repos/o/r/issues') {
        const issue = { number: issues.length + 1, state: 'open', ...JSON.parse(body) };
        issues.push(issue);
        res.writeHead(201); res.end(JSON.stringify(issue)); return;
      }
      if (req.method === 'GET') { res.writeHead(200); res.end(JSON.stringify(issues.filter((i) => i.state === 'open'))); return; }
      const m = req.url.match(/^\/repos\/o\/r\/issues\/(\d+)/);
      if (m && req.method === 'PATCH') issues[Number(m[1]) - 1].state = JSON.parse(body).state;
      res.writeHead(req.method === 'POST' ? 201 : 200); res.end('{}');
    });
  });
  t.after(() => { site.close(); api.close(); });
  const origin = `http://127.0.0.1:${site.address().port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uptime-'));
  const stateFile = path.join(dir, 'state');
  const base = {
    UPTIME_STATE_FILE: stateFile,
    UPTIME_URLS: `${origin}/health`,
    UPTIME_SIGNIN_URL: `${origin}/authorize`,
    UPTIME_GOOGLE_TOKEN_URL: `${origin}/token`,
    GH_TOKEN: 'test-token',
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_API_URL: `http://127.0.0.1:${api.address().port}`,
  };

  let r = await run(base);
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].title, 'Google sign-in on thumbgate.ai is broken (uptime check)');
  assert.match(issues[0].body, /deleted_client/);
  assert.equal(asked[0].get('client_id'), '123-abc.apps.googleusercontent.com');
  assert.match(fs.readFileSync(stateFile, 'utf8'), /^up /);

  r = await run(base);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(issues.length, 1);

  // Google having a bad moment is not a recovery and not a new outage.
  google = { error: 'temporarily_unavailable' };
  r = await run(base);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(issues[0].state, 'open');

  // A live client refuses only because no credential was sent: that is the healthy answer.
  google = { error: 'invalid_request', error_description: 'client_secret is missing.' };
  r = await run(base);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(issues[0].state, 'closed');
  assert.match(fs.readFileSync(`${stateFile}-signin`, 'utf8'), /^up /);
});

test('an unsent alert keeps the time it was first seen, and an unsent recovery is sent again', async (t) => {
  const site = await listen((req, res) => { res.writeHead(200); res.end('ok'); });
  let status = 200;
  const messages = [];
  const slack = await listen((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => { if (status === 200) messages.push(JSON.parse(body).text); res.writeHead(status); res.end('x'); });
  });
  t.after(() => { site.close(); slack.close(); });
  const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'uptime-')), 'state');
  const base = { UPTIME_STATE_FILE: stateFile, SLACK_WEBHOOK: `http://127.0.0.1:${slack.address().port}/hook` };
  const down = await closedPortUrl();

  // The outage was first seen long ago and no channel took the alert.
  fs.writeFileSync(stateFile, 'up 2026-12-14T10:00:00Z 2026-12-14T10:00:00Z\n');
  await run({ ...base, UPTIME_URLS: down });
  assert.match(messages[0], /first seen down 2026-12-14T10:00:00Z/);
  assert.equal(fs.readFileSync(stateFile, 'utf8'), 'down 2026-12-14T10:00:00Z\n');

  // It is back, but the recovery alert fails: it stays pending, then goes out once.
  status = 500;
  const up = `http://127.0.0.1:${site.address().port}/health`;
  await run({ ...base, UPTIME_URLS: up });
  assert.match(fs.readFileSync(stateFile, 'utf8'), /^down 2026-12-14T10:00:00Z \d{4}-/);
  status = 200;
  await run({ ...base, UPTIME_URLS: up });
  await run({ ...base, UPTIME_URLS: up });
  assert.equal(messages.length, 2);
  assert.match(messages[1], /back up/);
  assert.match(fs.readFileSync(stateFile, 'utf8'), /^up \S+\n$/);
});
