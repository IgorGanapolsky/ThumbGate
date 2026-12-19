'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const gates = require('../scripts/pr-discipline-gates');

function fakeGh(routes) {
  return async (pathname) => {
    for (const [pattern, value] of routes) {
      if (pattern instanceof RegExp ? pattern.test(pathname) : pathname === pattern) {
        return typeof value === 'function' ? value(pathname) : value;
      }
    }
    throw new Error(`unexpected GitHub call ${pathname}`);
  };
}

function files(n, linesEach = 1, prefix = 'src/f') {
  return Array.from({ length: n }, (_, i) => ({ filename: `${prefix}${i}.js`, additions: linesEach, deletions: 0 }));
}

const PR = { owner: 'o', repo: 'r', head: 'claude/x', base: 'main', title: 'feat(connector): hosted MCP keeps sign-in across redeploys' };

test('(c) PR create over 40 files or 1,000 lines is denied; lockfiles do not count', async () => {
  assert.equal((await gates.evaluatePrCreate(PR, { gh: fakeGh([[/\/compare\//, { files: files(41) }]]) })).rule, 'pr-size');
  const big = await gates.evaluatePrCreate(PR, { gh: fakeGh([[/\/compare\//, { files: files(5, 201) }]]) });
  assert.equal(big.rule, 'pr-size');
  const lock = await gates.evaluatePrCreate(PR, {
    gh: fakeGh([
      [/\/compare\//, { files: [...files(2, 10), { filename: 'package-lock.json', additions: 5000, deletions: 0 }] }],
      [/\/pulls\?state=open/, []],
    ]),
  });
  assert.equal(lock.deny, false);
});

test('(b) PR create with the same title as an open PR is denied', async () => {
  const gh = fakeGh([
    [/\/compare\//, { files: files(2) }],
    [/\/pulls\?state=open/, [{ number: 7, title: 'fix(connector): hosted MCP keeps sign in across redeploys', head: { ref: 'claude/other' } }]],
  ]);
  const r = await gates.evaluatePrCreate(PR, { gh });
  assert.equal(r.rule, 'pr-duplicate');
  assert.match(r.reason, /#7/);
});

test('(b) PR create that overlaps the same files as an open PR is denied; changesets ignored', async () => {
  const ours = [{ filename: 'src/api/server.js', additions: 3 }, { filename: 'scripts/mcp-oauth.js', additions: 3 }, { filename: '.changeset/a.md', additions: 1 }];
  const gh = fakeGh([
    [/\/compare\//, { files: ours }],
    [/\/pulls\?state=open/, [{ number: 9, title: 'Unrelated title words here', head: { ref: 'claude/y' } }]],
    [/\/pulls\/9\/files/, [{ filename: 'scripts/mcp-oauth.js' }, { filename: '.changeset/a.md' }]],
  ]);
  const r = await gates.evaluatePrCreate(PR, { gh });
  assert.equal(r.rule, 'pr-duplicate');
  assert.match(r.reason, /#9/);

  const noOverlap = await gates.evaluatePrCreate(PR, {
    gh: fakeGh([
      [/\/compare\//, { files: ours }],
      [/\/pulls\?state=open/, [{ number: 9, title: 'Unrelated title words here', head: { ref: 'claude/y' } }]],
      [/\/pulls\/9\/files/, [{ filename: '.changeset/a.md' }, { filename: 'README.md' }]],
    ]),
  });
  assert.equal(noOverlap.deny, false);

  // Only the changeset overlaps: must be allowed (fails if changesets were counted).
  const onlyChangeset = await gates.evaluatePrCreate(PR, {
    gh: fakeGh([
      [/\/compare\//, { files: [{ filename: 'src/a.js', additions: 1 }, { filename: '.changeset/a.md', additions: 1 }] }],
      [/\/pulls\?state=open/, [{ number: 9, title: 'Unrelated title words here', head: { ref: 'claude/y' } }]],
      [/\/pulls\/9\/files/, [{ filename: '.changeset/a.md' }]],
    ]),
  });
  assert.equal(onlyChangeset.deny, false);
});

test('(b) the PR for the same branch is not its own duplicate', async () => {
  const gh = fakeGh([[/\/compare\//, { files: files(2) }], [/\/pulls\?state=open/, [{ number: 5, title: PR.title, head: { ref: PR.head } }]]]);
  assert.equal((await gates.evaluatePrCreate(PR, { gh })).deny, false);
});

test('gh pr create is parsed into a PR request', () => {
  const p = gates.parseGhPrCreate('gh pr create --title "feat: x y z" --base main --head claude/x --repo o/r');
  assert.deepEqual(p, { title: 'feat: x y z', base: 'main', head: 'claude/x', repo: 'o/r', cd: null });
  const short = gates.parseGhPrCreate('cd ThumbGate && gh pr create -R o/target -H big -B release -t "dup title"');
  assert.deepEqual(short, { title: 'dup title', base: 'release', head: 'big', repo: 'o/target', cd: 'ThumbGate' });
  assert.equal(gates.parseGhPrCreate('gh pr view 5'), null);
  const mcp = gates.prFromToolInput('mcp__github__create_pull_request', { owner: 'o', repo: 'r', head: 'h', base: 'main', title: 't' });
  assert.equal(mcp.head, 'h');
});

function ledgerEnv() {
  return { THUMBGATE_PR_LEDGER_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'tg-ledger-')), HOME: os.tmpdir() };
}

test('(a) Stop is blocked while a PR this session opened is red, then allowed once green', async () => {
  const env = ledgerEnv();
  const recorded = gates.recordOpenedPrs({ session_id: 's1', tool_name: 'mcp__github__create_pull_request', tool_response: { url: 'https://github.com/o/r/pull/42' } }, { env });
  assert.deepEqual(recorded.map((p) => p.number), [42]);

  let conclusion = 'failure';
  const gh = fakeGh([
    [/\/pulls\/42$/, { state: 'open', labels: [], mergeable_state: 'unstable', head: { sha: 'abc' } }],
    [/\/commits\/abc\/check-runs/, () => ({ check_runs: [{ name: 'test', conclusion }] })],
  ]);
  const red = await gates.evaluateStop({ session_id: 's1' }, { env, gh });
  assert.equal(red.block, true);
  assert.match(red.reason, /#42.*red checks: test/);

  conclusion = 'success';
  const green = await gates.evaluateStop({ session_id: 's1' }, { env, gh });
  assert.equal(green.block, false);
});

test('(a) needs-fix, merge conflicts and needs-igor are handled', async () => {
  const env = ledgerEnv();
  gates.recordOpenedPrs({ session_id: 's2', tool_name: 'Bash', tool_input: { command: 'gh pr create --title t' }, tool_response: 'https://github.com/o/r/pull/7\n' }, { env });
  const make = (pr) => fakeGh([[/\/pulls\/7$/, pr], [/check-runs/, { check_runs: [] }]]);
  const fix = await gates.evaluateStop({ session_id: 's2' }, { env, gh: make({ state: 'open', labels: [{ name: 'needs-fix' }], head: { sha: 'x' } }) });
  assert.match(fix.reason, /needs-fix/);
  const dirty = await gates.evaluateStop({ session_id: 's2' }, { env, gh: make({ state: 'open', labels: [], mergeable_state: 'dirty', head: { sha: 'x' } }) });
  assert.match(dirty.reason, /merge conflicts/);
  const igor = await gates.evaluateStop({ session_id: 's2' }, { env, gh: make({ state: 'open', labels: [{ name: 'needs-igor' }], mergeable_state: 'clean', head: { sha: 'x' } }) });
  assert.equal(igor.block, false, 'the generated label alone is not a failure');
  const statusRed = await gates.evaluateStop({ session_id: 's2' }, {
    env,
    gh: fakeGh([[/\/pulls\/7$/, { state: 'open', labels: [], head: { sha: 'x' } }], [/check-runs/, { check_runs: [] }], [/\/status$/, { statuses: [{ state: 'failure', context: 'ci/legacy' }, { state: 'pending', context: 'other' }] }]]),
  });
  assert.match(statusRed.reason, /red statuses: ci\/legacy/);
  const unknown = await gates.evaluateStop({ session_id: 's2' }, { env, gh: fakeGh([[/pulls/, { state: 'open', head: { sha: 'x' } }]]) });
  assert.equal(unknown.block, false);
  assert.match(unknown.warning, /verify.*CI.*#7/);
  const merged = await gates.evaluateStop({ session_id: 's2' }, { env, gh: make({ state: 'closed', merged: true, labels: [] }) });
  assert.equal(merged.block, false);
});

test('needs-igor keeps conflicts and failed Entire checks actionable unless explicitly held', async () => {
  const pr = { owner: 'o', repo: 'r', number: 7 };
  const data = { state: 'open', labels: [{ name: 'needs-igor' }], mergeable_state: 'dirty', head: { sha: 'abc' } };
  const gh = fakeGh([
    ['/repos/o/r/pulls/7', data],
    [/\/commits\/abc\/check-runs/, { check_runs: [{ name: 'Entire Gates', conclusion: 'failure' }] }],
  ]);
  const problems = await gates.prProblems(pr, gh);
  assert.match(problems.join(' '), /merge conflicts.*red checks: Entire Gates/);
  const partial = fakeGh([['/repos/o/r/pulls/7', data]]);
  assert.match((await gates.prProblems(pr, partial)).join(' '), /merge conflicts/, 'missing checks cannot erase a known conflict');
  for (const name of ['do-not-merge', 'igor-review']) {
    const held = { ...data, labels: [...data.labels, { name }] };
    assert.deepEqual(await gates.prProblems(pr, fakeGh([['/repos/o/r/pulls/7', held]])), []);
  }
});

test('only confirmed clean mergeability clears a stale needs-rebase warning', async () => {
  const pr = { owner: 'o', repo: 'r', number: 7 };
  const check = (mergeable, mergeable_state) => gates.prProblems(pr, fakeGh([['/repos/o/r/pulls/7', {
    state: 'open', labels: [{ name: 'needs-igor' }, { name: 'needs-rebase' }], mergeable, mergeable_state,
  }]]));
  assert.deepEqual(await check(true, 'clean'), []);
  assert.match((await check(null, 'unknown')).join(' '), /needs-rebase/);
  assert.match((await check(false, 'dirty')).join(' '), /merge conflicts/);
});

test('(a) Stop gives up blocking after 3 tries so a session cannot loop forever', async () => {
  const env = ledgerEnv();
  gates.recordOpenedPrs({ session_id: 's3', tool_name: 'mcp__github__create_pull_request', tool_response: 'https://github.com/o/r/pull/1' }, { env });
  const gh = fakeGh([[/\/pulls\/1$/, { state: 'open', labels: [{ name: 'needs-fix' }], head: {} }]]);
  const results = [];
  for (let i = 0; i < 4; i += 1) results.push(await gates.evaluateStop({ session_id: 's3' }, { env, gh }));
  assert.deepEqual(results.map((r) => r.block), [true, true, true, false]);
  assert.match(results[3].warning, /after 3 blocks/);
});

test('config shares the reply gates switch and can override limits', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-prd-cfg-'));
  assert.equal(gates.loadConfig({ cwd: dir, env: {} }).enabled, false);
  fs.mkdirSync(path.join(dir, 'config'));
  fs.writeFileSync(path.join(dir, 'config', 'pr-discipline.json'), JSON.stringify({ enabled: true, maxFiles: 10 }));
  assert.deepEqual([gates.loadConfig({ cwd: dir, env: {} }).enabled, gates.loadConfig({ cwd: dir, env: {} }).maxFiles], [true, 10]);
});

test('main fails open on an internal error and emits a deny in hook format', async () => {
  const chunks = [];
  const orig = process.stdout.write;
  process.stdout.write = (c) => { chunks.push(String(c)); return true; };
  try {
    await gates.main('pre', {
      env: { THUMBGATE_PR_DISCIPLINE: '1' },
      stdin: JSON.stringify({ tool_name: 'mcp__github__create_pull_request', tool_input: PR }),
      gh: fakeGh([[/\/compare\//, { files: files(41) }]]),
    });
    await gates.main('pre', {
      env: { THUMBGATE_PR_DISCIPLINE: '1' },
      stdin: JSON.stringify({ tool_name: 'mcp__github__create_pull_request', tool_input: PR }),
      gh: async () => { throw new Error('network down'); },
    });
  } finally {
    process.stdout.write = orig;
  }
  const deny = JSON.parse(chunks[0]);
  assert.equal(deny.hookSpecificOutput.permissionDecision, 'deny');
  assert.deepEqual(JSON.parse(chunks[1]), {}, 'network failure fails open');
});

test('(c) a Bash create on an unpushed branch is sized from the local diff, and the title check still runs', async () => {
  const numstat = Array.from({ length: 41 }, (_, i) => `1\t0\tsrc/f${i}.js`).join('\n');
  const git = (args) => (args[0] === 'diff' ? numstat : '');
  const noCompare = fakeGh([[/\/compare\//, () => { throw new Error('404'); }], [/\/pulls\?/, []]]);
  const local = await gates.evaluatePrCreate({ ...PR, cwd: '/repo' }, { gh: noCompare, git });
  assert.equal(local.rule, 'pr-size', 'unpushed branch still sized');

  const dupTitle = fakeGh([
    [/\/compare\//, () => { throw new Error('404'); }],
    [/\/pulls\?/, [{ number: 9, title: PR.title, head: { ref: 'claude/other' } }]],
  ]);
  const dup = await gates.evaluatePrCreate(PR, { gh: dupTitle });
  assert.equal(dup.rule, 'pr-duplicate', 'title check does not depend on the compare call');
});

test('npm run ship counts as a PR create, before and after', () => {
  assert.ok(gates.parseGhPrCreate('npm run ship -- --title "feat: x"'));
  assert.equal(gates.parseGhPrCreate('npm run ship -- --title "feat: x"').title, 'feat: x');
  assert.ok(gates.parseGhPrCreate('node scripts/ship.js --no-wait'));
  assert.equal(gates.parseGhPrCreate('npm run shipit'), null);
  const env = ledgerEnv();
  const recorded = gates.recordOpenedPrs({
    session_id: 'ship1',
    tool_name: 'Bash',
    tool_input: { command: 'npm run ship' },
    tool_response: { stdout: 'ship: opened https://github.com/o/r/pull/77\nwaiting for gate' },
  }, { env });
  assert.deepEqual(recorded.map((p) => p.number), [77]);
  assert.equal(gates.parseGhPrCreate('npm run ship:preview'), null);
  const url = 'https://github.com/o/r/pull/77';
  for (const [command, stdout] of [
    ['node scripts/ship.js', '[ship] Updated ' + url + '\nsee also https://github.com/o/r/pull/12'],
    ['output=$(npm run ship)', '[ship] Timed out after 1 min waiting on ' + url + '. Waiting on tests'],
    ['echo "about to run npm run ship now"; gh pr create --title "npm run ship"', url],
  ]) {
    assert.ok(gates.parseGhPrCreate(command));
    assert.deepEqual(gates.recordOpenedPrs({ tool_name: 'Bash', tool_input: { command }, tool_response: { stdout } }, { env }), recorded);
  }
});

test('Codex GitHub creates use the target repo and only claim the returned PR', () => {
  const env = ledgerEnv();
  const tool_name = 'mcp__codex_apps__github_create_pull_request';
  const tool_input = { repository_full_name: 'o/r', head_branch: PR.head, base_branch: PR.base, title: PR.title };
  assert.deepEqual(gates.prFromToolInput(tool_name, tool_input), PR);
  const structuredContent = { display_url: 'https://github.com/o/r/pull/42', body: 'Replaces https://github.com/o/r/pull/3' };
  const payload = { session_id: 'codex', tool_name, tool_input, tool_response: { structuredContent } };
  assert.deepEqual(gates.recordOpenedPrs(payload, { env }), [{ owner: 'o', repo: 'r', number: 42 }]);
  const error = { isError: true, content: [{ text: 'Already exists https://github.com/o/r/pull/3' }] };
  assert.deepEqual(gates.recordOpenedPrs({ ...payload, tool_response: error }, { env }), []);
});

test('legacy GitHub MCP JSON in text blocks records only the created PR and blocks Stop on red CI', async () => {
  const env = ledgerEnv();
  const pr = { html_url: 'https://github.com/o/r/pull/42', url: 'https://api.github.com/repos/o/r/pulls/42', body: 'Replaces https://github.com/o/r/pull/3' };
  const block = { type: 'text', text: JSON.stringify(pr) };
  const envelope = { content: [{ type: 'text', text: 'created' }, block] };
  const payload = { session_id: 'legacy', tool_name: 'mcp__github__create_pull_request' };
  for (const tool_response of [envelope, JSON.stringify(envelope), envelope.content, block.text, pr, pr.html_url]) {
    assert.deepEqual(gates.recordOpenedPrs({ ...payload, tool_response }, { env }), [{ owner: 'o', repo: 'r', number: 42 }]);
  }
  const gh = fakeGh([
    ['/repos/o/r/pulls/42', { state: 'open', head: { sha: 'abc' } }],
    [/\/commits\/abc\/check-runs/, { check_runs: [{ name: 'Entire Gates', conclusion: 'failure' }] }],
  ]);
  const stop = await gates.evaluateStop(payload, { env, gh });
  assert.equal(stop.block, true);
  assert.match(stop.reason, /o\/r#42.*red checks: Entire Gates/);
});

test('MCP creates without a returned PR URL never claim links in response bodies', () => {
  const env = ledgerEnv();
  const body = 'Replaces https://github.com/o/r/pull/3';
  const text = JSON.stringify({ html_url: 'https://github.com/o/r/pull/3' });
  for (const tool_response of [
    { structuredContent: { body } }, { body }, { url: { body } }, body,
    { isError: true, content: [{ type: 'text', text }] },
    { content: [{ type: 'image', text }, { type: 'text', text: JSON.stringify({ body }) }] },
    { content: [{ type: 'text', text: body }, { type: 'text', text: text.slice(0, -1) }] },
  ]) {
    const payload = { session_id: 'codex', tool_name: 'mcp__codex_apps__github_create_pull_request', tool_response };
    assert.deepEqual(gates.recordOpenedPrs(payload, { env }), []);
  }
  assert.equal(fs.existsSync(path.join(env.THUMBGATE_PR_LEDGER_DIR, 'session-prs.json')), false);
});

test('the ledger keeps entries another session recorded while Stop was checking GitHub', async () => {
  const env = ledgerEnv();
  gates.recordOpenedPrs({ session_id: 'a', tool_name: 'Bash', tool_input: { command: 'gh pr create -t x' }, tool_response: 'https://github.com/o/r/pull/1' }, { env });
  const gh = async (p) => {
    if (/\/pulls\/1$/.test(p)) {
      gates.recordOpenedPrs({ session_id: 'b', tool_name: 'Bash', tool_input: { command: 'gh pr create -t y' }, tool_response: 'https://github.com/o/r/pull/2' }, { env });
      return { state: 'open', labels: [{ name: 'needs-fix' }] };
    }
    return {};
  };
  assert.equal((await gates.evaluateStop({ session_id: 'a' }, { env, gh })).block, true);
  const ledger = JSON.parse(fs.readFileSync(path.join(env.THUMBGATE_PR_LEDGER_DIR, 'session-prs.json'), 'utf8'));
  assert.deepEqual(ledger.b.prs.map((p) => p.number), [2], "session b's PR survived a's Stop write");
  assert.equal(ledger.a.stopBlocks, 1);
});
