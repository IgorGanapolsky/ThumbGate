'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  isBareBotAuthor,
  totalAdditions,
  newFilesAdded,
} = require('../scripts/audit-pr-bot-contamination.js');

test('isBareBotAuthor flags bare actions@github.com identity', () => {
  assert.equal(isBareBotAuthor({ commit: { author: { email: 'actions@github.com' } } }), true);
  assert.equal(isBareBotAuthor({ commit: { author: { email: 'ACTIONS@github.com' } } }), true, 'case-insensitive');
});

test('isBareBotAuthor does NOT flag registered github-actions[bot]', () => {
  // The standard GitHub Actions bot uses this email; it's allowed because
  // commits from named workflows come through this identity legitimately.
  assert.equal(isBareBotAuthor({
    commit: { author: { email: '41898282+github-actions[bot]@users.noreply.github.com' } },
  }), false);
  assert.equal(isBareBotAuthor({
    commit: { author: { email: 'github-actions[bot]@users.noreply.github.com' } },
  }), false);
});

test('isBareBotAuthor does NOT flag human-authored commits', () => {
  assert.equal(isBareBotAuthor({ commit: { author: { email: 'igor@example.com' } } }), false);
  assert.equal(isBareBotAuthor({ commit: { author: { email: '' } } }), false);
  assert.equal(isBareBotAuthor({}), false, 'missing nested fields tolerated');
});

test('totalAdditions sums all per-file additions', () => {
  const detail = {
    files: [
      { filename: 'a.js', additions: 10, deletions: 0, status: 'modified' },
      { filename: 'b.js', additions: 50, deletions: 5, status: 'modified' },
      { filename: 'c.py', additions: 700, deletions: 0, status: 'added' },
    ],
  };
  assert.equal(totalAdditions(detail), 760);
});

test('totalAdditions tolerates missing files array', () => {
  assert.equal(totalAdditions({}), 0);
  assert.equal(totalAdditions({ files: [] }), 0);
});

test('newFilesAdded returns only "added" status entries with line counts', () => {
  const detail = {
    files: [
      { filename: 'a.js', additions: 10, status: 'modified' },
      { filename: 'b.js', additions: 50, status: 'added' },
      { filename: 'c.py', additions: 700, status: 'added' },
      { filename: 'd.js', additions: 3, status: 'removed' },
    ],
  };
  assert.deepEqual(newFilesAdded(detail), ['b.js (+50)', 'c.py (+700)']);
});

test('regression: the bee4938a contamination pattern would have been caught', () => {
  // Simulates the actual commit that contaminated PR #1910:
  // bee4938a feat(eval): add offline feedback quality report
  //   by GitHub Actions <actions@github.com>
  //   added scripts/feedback_quality_eval.py (+693 lines)
  const commit = { commit: { author: { email: 'actions@github.com' } } };
  const detail = {
    files: [
      { filename: 'scripts/feedback_quality_eval.py', additions: 693, status: 'added' },
    ],
  };
  assert.equal(isBareBotAuthor(commit), true);
  assert.equal(totalAdditions(detail), 693);
  assert.ok(693 > 100, 'exceeds default LARGE_ADD_THRESHOLD=100, would fail audit');
  assert.deepEqual(
    newFilesAdded(detail),
    ['scripts/feedback_quality_eval.py (+693)']
  );
});

// ---- main(): run the real script as CI does, with GitHub's API replaced by fixtures ----------

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'audit-pr-bot-contamination.js');
const BARE = { commit: { author: { email: 'actions@github.com' }, message: 'feat: add eval\n\nbody' } };
const HUMAN = { commit: { author: { email: 'igor@example.com' }, message: 'fix: redirect' } };

// routes: { '<url path>': json }. A path missing from routes answers 404; `calls` lists what was asked.
function runAudit({ routes, env = {} }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-audit-'));
  try {
    const preload = path.join(dir, 'fetch-stub.js');
    fs.writeFileSync(preload, `
      const routes = ${JSON.stringify(routes)};
      globalThis.fetch = async (url) => {
        const key = String(url).replace('https://api.github.com', '');
        console.log('FETCH ' + key);
        if (!(key in routes)) return { ok: false, status: 404, text: async () => 'not found' };
        return { ok: true, status: 200, json: async () => routes[key] };
      };
    `);
    const baseEnv = { PATH: process.env.PATH, GITHUB_REPOSITORY: 'o/r', PR_NUMBER: '7', GH_TOKEN: 't' };
    const result = spawnSync(process.execPath, ['--require', preload, SCRIPT], {
      env: { ...baseEnv, ...env }, encoding: 'utf8', timeout: 30000,
    });
    return { status: result.status, out: `${result.stdout}${result.stderr}` };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const pr = (ref) => ({ '/repos/o/r/pulls/7': { head: { ref } } });
const commitsPath = (page = 1) => `/repos/o/r/pulls/7/commits?per_page=30&page=${page}`;
const detail = (files) => ({ files });

test('main refuses to run without repo, PR number and token (exit 2)', () => {
  for (const missing of ['GITHUB_REPOSITORY', 'PR_NUMBER', 'GH_TOKEN']) {
    const result = runAudit({ routes: {}, env: { [missing]: '' } });
    assert.equal(result.status, 2, `${missing} missing`);
    assert.match(result.out, /Required env: GITHUB_REPOSITORY, PR_NUMBER, GH_TOKEN/);
    assert.doesNotMatch(result.out, /FETCH/, 'no API call is made without full config');
  }
});

test('main skips automation-owned branches without listing commits', () => {
  for (const ref of ['auto/x', 'agent/x', 'claude/x', 'codex/x', 'dependabot/npm/y', 'renovate/z', 'trunk-merge/pr-7']) {
    const result = runAudit({ routes: pr(ref) });
    assert.equal(result.status, 0, ref);
    assert.match(result.out, /automation-owned branch; skipping audit/);
    assert.doesNotMatch(result.out, /commits\?per_page/, `${ref}: commits are not fetched`);
  }
});

test('main does not skip a branch that merely contains an automation word', () => {
  const result = runAudit({ routes: { ...pr('feature/claude-notes'), [commitsPath()]: [] } });
  assert.equal(result.status, 0);
  assert.doesNotMatch(result.out, /skipping audit/);
  assert.match(result.out, /inspecting 0 commit\(s\)/);
});

test('main passes a PR with only human commits and never fetches commit detail', () => {
  const result = runAudit({ routes: { ...pr('fix/redirect'), [commitsPath()]: [{ sha: 'a'.repeat(40), ...HUMAN }] } });
  assert.equal(result.status, 0);
  assert.match(result.out, /No contamination detected/);
  assert.doesNotMatch(result.out, /repos\/o\/r\/commits\//);
});

test('main fails (exit 1) on a bare-bot commit that adds a large new file, and names it', () => {
  const sha = 'bee4938a' + '0'.repeat(32);
  const result = runAudit({
    routes: {
      ...pr('fix/redirect'),
      [commitsPath()]: [{ sha, ...BARE }],
      [`/repos/o/r/commits/${sha}`]: detail([{ filename: 'scripts/feedback_quality_eval.py', additions: 693, status: 'added' }]),
    },
  });
  assert.equal(result.status, 1);
  assert.match(result.out, /Bot-contamination detected/);
  assert.match(result.out, /bee4938a "feat: add eval"/, 'short sha and first message line');
  assert.match(result.out, /author=actions@github\.com {2}additions=\+693/);
  assert.match(result.out, /new files: scripts\/feedback_quality_eval\.py \(\+693\)/);
  assert.match(result.out, /git revert <sha>/);
});

test('main tolerates a small bare-bot modification, but not a new file or a larger edit', () => {
  const run = (files, env) => {
    const sha = 'c'.repeat(40);
    return runAudit({
      env,
      routes: { ...pr('fix/redirect'), [commitsPath()]: [{ sha, ...BARE }], [`/repos/o/r/commits/${sha}`]: detail(files) },
    });
  };
  const small = run([{ filename: 'a.js', additions: 100, status: 'modified' }]);
  assert.equal(small.status, 0, 'exactly 100 added lines on modified files is tolerated');
  assert.match(small.out, /bare-bot-authored \(100 lines, 0 new files\) — tolerated/);
  const over = run([{ filename: 'a.js', additions: 101, status: 'modified' }]);
  assert.equal(over.status, 1, '101 lines is a violation');
  const tinyNew = run([{ filename: 'new.js', additions: 3, status: 'added' }]);
  assert.equal(tinyNew.status, 1, 'any new file by the bare bot is a violation, however small');
  const raised = run([{ filename: 'a.js', additions: 150, status: 'modified' }], { LARGE_ADD_THRESHOLD: '200' });
  assert.equal(raised.status, 0, 'LARGE_ADD_THRESHOLD is honoured');
  assert.match(raised.out, /threshold=200/);
});

test('main shows five new files and counts the rest', () => {
  const sha = 'd'.repeat(40);
  const files = Array.from({ length: 8 }, (_, i) => ({ filename: `f${i}.js`, additions: 1, status: 'added' }));
  const result = runAudit({
    routes: { ...pr('fix/x'), [commitsPath()]: [{ sha, ...BARE }], [`/repos/o/r/commits/${sha}`]: detail(files) },
  });
  assert.equal(result.status, 1);
  assert.match(result.out, /f0\.js \(\+1\), f1\.js \(\+1\), f2\.js \(\+1\), f3\.js \(\+1\), f4\.js \(\+1\) \(\+3 more\)/);
  assert.doesNotMatch(result.out, /f5\.js/);
});

test('ALLOW_BARE_BOT_AUTHOR=1 reports the violation but exits 0', () => {
  const sha = 'e'.repeat(40);
  const result = runAudit({
    env: { ALLOW_BARE_BOT_AUTHOR: '1' },
    routes: {
      ...pr('fix/x'), [commitsPath()]: [{ sha, ...BARE }],
      [`/repos/o/r/commits/${sha}`]: detail([{ filename: 'big.py', additions: 400, status: 'added' }]),
    },
  });
  assert.equal(result.status, 0);
  assert.match(result.out, /Bot-contamination detected/);
  assert.match(result.out, /downgrading to warning, not failing/);
});

test('main reads every commit page (30 per page) and finds a violation on page two', () => {
  const page1 = Array.from({ length: 30 }, (_, i) => ({ sha: `h${i}`.padEnd(40, '0'), ...HUMAN }));
  const bad = 'f'.repeat(40);
  const result = runAudit({
    routes: {
      ...pr('fix/x'),
      [commitsPath(1)]: page1,
      [commitsPath(2)]: [{ sha: bad, ...BARE }],
      [`/repos/o/r/commits/${bad}`]: detail([{ filename: 'big.py', additions: 500, status: 'added' }]),
    },
  });
  assert.equal(result.status, 1);
  assert.match(result.out, /inspecting 31 commit\(s\)/);
  assert.match(result.out, /page=2/);
  assert.doesNotMatch(result.out, /&page=3$/m, 'stops once a page has fewer than 30 commits');
});

test('a GitHub API error is fatal (exit 2) and says which request failed', () => {
  const result = runAudit({ routes: {} });
  assert.equal(result.status, 2);
  assert.match(result.out, /FATAL: GitHub 404 \/repos\/o\/r\/pulls\/7: not found/);
});

test('totalAdditions ignores entries whose additions are missing or not numbers', () => {
  assert.equal(totalAdditions({ files: [{ filename: 'a' }, { filename: 'b', additions: 'many' }, { filename: 'c', additions: 4 }] }), 4);
});

test('a violation without a commit message is still reported, with an empty message', () => {
  const sha = '9'.repeat(40);
  const result = runAudit({
    routes: {
      ...pr('fix/x'),
      [commitsPath()]: [{ sha, commit: { author: { email: 'actions@github.com' } } }],
      [`/repos/o/r/commits/${sha}`]: detail([{ filename: 'big.py', additions: 400, status: 'added' }]),
    },
  });
  assert.equal(result.status, 1);
  assert.match(result.out, /99999999 ""/);
});
