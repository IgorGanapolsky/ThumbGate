'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const recap = require('../scripts/recap');

const T0 = Date.parse('2026-12-01T12:00:00Z');
const H = 60 * 60 * 1000;
const iso = (ms) => new Date(ms).toISOString();
// Built at runtime so no live-looking key literal sits in the source.
const FAKE_KEY = ['sk', 'live', 'abcdefghijklmnop1234'].join('_');

const report = {
  totals: { blocks: 2, held: 1, overridden: 1, rerunAllowed: 0, falseBlocks: 1, falseBlockPct: 50 },
  routine: { blocks: 2, falseBlocks: 1, falseBlockPct: 50 },
  warnings: 3,
  byGate: [{ gateId: 'gate-a', routine: true, blocks: 2, falseBlocks: 1, held: 1 }],
  blocks: [
    { at: iso(T0 + H), gateId: 'gate-a', toolName: 'Bash', target: `curl -H "Authorization: Bearer ${FAKE_KEY}" x`, outcome: 'held' },
    { at: iso(T0 + 30 * H), gateId: 'gate-a', toolName: 'Bash', target: 'npm publish', outcome: 'overridden' },
  ],
};

test('a block links to the first commit made within 12 hours after it, never an earlier or distant one', () => {
  const commits = [
    { sha: 'a'.repeat(40), at: T0, subject: 'before the block' },
    { sha: 'b'.repeat(40), at: T0 + 2 * H, subject: 'after the first block' },
    { sha: 'c'.repeat(40), at: T0 + 50 * H, subject: 'two days later' },
  ];
  const r = recap.buildRecap({ report, commits, sinceMs: 7 * 24 * H, now: T0 + 60 * H });
  assert.equal(r.blocks[0].commit.sha, 'b'.repeat(40));
  assert.equal(r.blocks[1].commit, null);
  assert.equal(r.linkedBlocks, 1);
});

test('blocks from another project are not linked to this repository\'s commits', () => {
  const mixed = { ...report, blocks: [{ ...report.blocks[0], project: 'proj-other' }, { ...report.blocks[1], at: iso(T0 + 3 * H), project: 'proj-here' }] };
  const commits = [{ sha: 'e'.repeat(40), at: T0 + 4 * H, subject: 'here' }];
  const r = recap.buildRecap({ report: mixed, commits, projectKey: 'proj-here', sinceMs: 7 * 24 * H, now: T0 + 60 * H });
  assert.equal(r.blocks[0].commit, null);
  assert.equal(r.blocks[1].commit.sha, 'e'.repeat(40));
});

test('space-separated flag values are read like the equals form', () => {
  const orig = process.stdout.write;
  let out = '';
  process.stdout.write = (c) => { out += c; return true; };
  try { recap.recapCmd(['--since', '1h', '--json', '--repo', os.tmpdir()]); } finally { process.stdout.write = orig; }
  const j = JSON.parse(out);
  assert.equal(Math.round((Date.parse(j.until) - Date.parse(j.since)) / 60000), 60);
  assert.equal(j.commits, 0);
});

test('secrets in block targets and commit subjects are redacted in the output', () => {
  const commits = [{ sha: 'd'.repeat(40), at: T0 + 2 * H, subject: recap.clean(`use key ${FAKE_KEY} here`) }];
  const r = recap.buildRecap({ report, commits, sinceMs: 7 * 24 * H, now: T0 + 60 * H });
  const md = recap.formatRecapMarkdown(r);
  assert.ok(!md.includes(FAKE_KEY));
  assert.match(md, /REDACTED/);
});

test('thumbs outside the window are ignored and the markdown shows the headline numbers', () => {
  const thumbs = [
    { at: T0 + 5 * H, sig: 'down', context: 'agent ran npm publish without asking' },
    { at: T0 + 6 * H, sig: 'up', context: 'good' },
    { at: T0 - 100 * 24 * H, sig: 'down', context: 'ancient' },
  ];
  const r = recap.buildRecap({ report, thumbs, sinceMs: 7 * 24 * H, now: T0 + 60 * H });
  assert.deepEqual([r.lessons.down, r.lessons.up], [1, 1]);
  const md = recap.formatRecapMarkdown(r);
  assert.match(md, /Blocks: \*\*2\*\*/);
  assert.match(md, /False blocks: 1 of 2 \(50%\)/);
  assert.match(md, /agent ran npm publish/);
  assert.doesNotMatch(md, /ancient/);
});

test('readCommits reads this checkout and returns [] outside a repo', (t) => {
  const root = path.join(__dirname, '..');
  if (!fs.existsSync(path.join(root, '.git'))) t.skip('not a git checkout');
  const commits = recap.readCommits(root, 3650 * 24 * H);
  assert.ok(commits.length >= 1);
  assert.match(commits[0].sha, /^[0-9a-f]{40}$/);
  assert.equal(typeof commits[0].subject, 'string');
  assert.deepEqual(recap.readCommits(path.join(os.tmpdir(), 'definitely-not-a-repo-xyz'), 24 * H), []);
});

test('empty window prints zeros without throwing', () => {
  const empty = { totals: { blocks: 0, held: 0, overridden: 0, rerunAllowed: 0, falseBlocks: 0, falseBlockPct: null }, routine: {}, warnings: 0, byGate: [], blocks: [] };
  const md = recap.formatRecapMarkdown(recap.buildRecap({ report: empty, sinceMs: 7 * 24 * H, now: T0 }));
  assert.match(md, /Blocks: \*\*0\*\*/);
});

test('oversight counts calls that stayed stopped and gives a digest that changes when an outcome changes', () => {
  const r = recap.buildRecap({ report, commits: [], sinceMs: 7 * 24 * H, now: T0 + 60 * H });
  assert.equal(r.oversight.stoppedBeforeRun, 1);
  assert.equal(r.oversight.letThrough, 1);
  assert.match(r.oversight.digest, /^[0-9a-f]{64}$/);
  const flipped = { ...report, blocks: [{ ...report.blocks[0], outcome: 'overridden' }, report.blocks[1]] };
  const r2 = recap.buildRecap({ report: flipped, commits: [], sinceMs: 7 * 24 * H, now: T0 + 60 * H });
  assert.notEqual(r2.oversight.digest, r.oversight.digest);
  assert.match(recap.formatRecapMarkdown(r), /Oversight: \*\*1\*\* of 2 blocked calls were not retried and allowed within an hour/);
});

test('reverts are counted from commit subjects and reported as a share of commits', () => {
  assert.equal(recap.isRevert('Revert "feat: x"'), true);
  assert.equal(recap.isRevert('revert: bad change'), true);
  assert.equal(recap.isRevert('feat: reverts the old path'), false);
  const commits = [
    { sha: 'a'.repeat(40), at: T0, subject: 'feat: one' },
    { sha: 'b'.repeat(40), at: T0 + H, subject: 'Revert "feat: one"' },
    { sha: 'c'.repeat(40), at: T0 + 2 * H, subject: 'fix: two' },
    { sha: 'd'.repeat(40), at: T0 + 3 * H, subject: 'feat: three' },
  ];
  const r = recap.buildRecap({ report, commits, sinceMs: 7 * 24 * H, now: T0 + 4 * H });
  assert.equal(r.reverts, 1);
  assert.match(recap.formatRecapMarkdown(r), /Reverts: 1 of 4 commits \(25%\)/);
});

test('immune balance reads the recap counts: over-blocking, weak response, no signal, balanced', () => {
  const mk = (totals, down) => ({ totals, lessons: { down } });
  assert.equal(recap.immuneBalance(mk({ blocks: 8, held: 5, falseBlocks: 3, falseBlockPct: 38 }, 4)).state, 'over-blocking');
  assert.equal(recap.immuneBalance(mk({ blocks: 4, held: 1, falseBlocks: 3, falseBlockPct: 75 }, 4)).state, 'balanced', 'too few blocks to call it');
  assert.equal(recap.immuneBalance(mk({ blocks: 0, held: 0, falseBlocks: 0, falseBlockPct: null }, 3)).state, 'weak-response');
  assert.equal(recap.immuneBalance(mk({ blocks: 0, held: 0, falseBlocks: 0, falseBlockPct: null }, 0)).state, 'no-signal');
  assert.equal(recap.immuneBalance(mk({ blocks: 10, held: 9, falseBlocks: 1, falseBlockPct: 10 }, 6)).state, 'balanced');
});

test('recap markdown prints the immune balance with the analogy label', () => {
  const r = recap.buildRecap({ report, commits: [], sinceMs: 7 * 24 * H, now: T0 + 60 * H });
  const md = recap.formatRecapMarkdown(r);
  assert.match(md, /## Immune balance \(an analogy over the counts above\)/);
  assert.match(md, /false blocks \(autoimmune-like\): 1 \(50%\)/);
});

test('rule stability looks at the last 5 sessions per gate and flags noisy, mostly-stable, stable and too-early', () => {
  const mk = (gateId, n, outcomes) => outcomes.slice(0, n).map((outcome, i) => ({ at: iso(T0 + i * H), gateId, sessionId: `${gateId}-s${i}`, outcome }));
  const blocks = [
    ...mk('g-noisy', 5, ['held', 'overridden', 'held', 'rerun-allowed', 'held']),
    ...mk('g-stable', 6, ['overridden', 'held', 'held', 'held', 'held', 'held']),
    ...mk('g-mostly', 4, ['held', 'held', 'overridden', 'held']),
    ...mk('g-new', 2, ['held', 'held']),
    { at: iso(T0), gateId: 'g-day', outcome: 'held' }, { at: iso(T0 + H), gateId: 'g-day', outcome: 'held' },
  ];
  const rows = recap.stabilityOf(blocks);
  const by = Object.fromEntries(rows.map((x) => [x.gateId, x]));
  assert.equal(by['g-noisy'].verdict, 'noisy');
  assert.equal(by['g-stable'].verdict, 'stable', 'the old override fell out of the last 5');
  assert.equal(by['g-stable'].sessions, 5);
  assert.equal(by['g-mostly'].verdict, 'mostly-stable');
  assert.equal(by['g-new'].verdict, 'too-early');
  assert.equal(by['g-day'].sessions, 1, 'rows with no session id group by day');
  assert.equal(rows[0].gateId, 'g-noisy', 'noisiest first');
  const md = recap.formatRecapMarkdown(recap.buildRecap({ report: { ...report, blocks }, sinceMs: 7 * 24 * H, now: T0 + 60 * H }));
  assert.match(md, /## Rule stability/);
  assert.match(md, /`g-noisy` \*\*noisy\*\* ● ○ ● ○ ●/);
});

test('empty window has no stability section', () => {
  assert.deepEqual(recap.stabilityOf([]), []);
});
