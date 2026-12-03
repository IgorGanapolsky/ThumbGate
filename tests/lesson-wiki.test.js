'use strict';

// Lesson wiki (scripts/lesson-wiki.js): raw thumbs and recovered failures -> one consolidated entry per lesson ->
// gates linked and a Claude Code skill compiled from the proven entries (WikiSkill, arXiv 2608.27454).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const wiki = require('../scripts/lesson-wiki');

const CLI = path.join(__dirname, '..', 'bin', 'cli.js');

function down(id, at, text, command) {
  return {
    id, timestamp: at, signal: 'negative', reviewOrigin: 'human',
    title: `MISTAKE: ${text.slice(0, 80)}...`,
    content: `What went wrong: ${text}\nAction needed: investigate and prevent recurrence`,
    lastAction: command ? { tool: 'Bash', command } : null,
  };
}

const RESET = 'thumbs down: you ran npm run db:reset without asking and it wiped my seed data. Never run npm run db:reset unless I ask for it.';

test('a typed thumbs-down becomes one entry with the mistake and the correction apart', () => {
  const items = wiki.rawFromLessons([down('m1', '2026-12-01T10:00:00Z', RESET, 'npm run db:reset')]);
  const { wiki: w, added } = wiki.mergeWiki({ entries: [] }, items, { gates: [] });
  assert.equal(added, 1);
  const e = w.entries[0];
  assert.equal(e.kind, 'mistake');
  assert.equal(e.title, 'you ran npm run db:reset without asking and it wiped my seed data');
  assert.match(e.do, /^Never run npm run db:reset unless I ask/);
  assert.deepEqual(e.commands, ['npm run db:reset']);
  assert.equal(e.status, 'proven');
  assert.equal(e.goldfish.pass, true);
});

test('a second thumb on the same command merges into the entry, keeps history and counts the repeat', () => {
  const first = wiki.mergeWiki({ entries: [] }, wiki.rawFromLessons([down('m1', '2026-12-01T10:00:00Z', RESET, 'npm run db:reset')]), { gates: [] }).wiki;
  first.entries[0].notes = 'seed lives in prisma/seed.ts';
  const again = 'thumbs down: you reset the database again with npm run db:reset. Always ask before any reset and back up the seed first.';
  const items = wiki.rawFromLessons([
    down('m1', '2026-12-01T10:00:00Z', RESET, 'npm run db:reset'),
    down('m2', '2026-12-02T10:00:00Z', again, 'npm run db:reset'),
  ]);
  const { wiki: w, added, updated } = wiki.mergeWiki(first, items, { gates: [] });
  assert.equal(added, 0);
  assert.equal(updated, 1);
  assert.equal(w.entries.length, 1);
  const e = w.entries[0];
  assert.equal(e.revision, 2);
  assert.equal(e.counts.down, 2);
  assert.equal(e.repeatsAfterFirst, 1);
  assert.match(e.do, /^Always ask before any reset/);
  assert.equal(e.history.length, 1);
  assert.equal(e.notes, 'seed lives in prisma/seed.ts', 'a person\'s notes survive the rebuild');
});

test('rebuilding from the same raw layer changes nothing (idempotent)', () => {
  const items = wiki.rawFromLessons([down('m1', '2026-12-01T10:00:00Z', RESET, 'npm run db:reset')]);
  const a = wiki.mergeWiki({ entries: [] }, items, { gates: [] }).wiki;
  const b = wiki.mergeWiki(a, items, { gates: [] });
  assert.equal(b.added + b.updated, 0);
  assert.deepEqual(b.wiki, a);
});

test('different commands stay separate entries; a command-less thumb with the same words joins by text', () => {
  const items = wiki.rawFromLessons([
    down('a', '2026-12-01T10:00:00Z', RESET, 'npm run db:reset'),
    down('b', '2026-12-01T11:00:00Z', 'thumbs down: you ran git clean -fdx and deleted my local env files. Never run git clean -fdx here.', 'git clean -fdx'),
    down('c', '2026-12-01T12:00:00Z', 'you ran npm run db:reset without asking and it wiped my seed data again. Never do that.', null),
  ]);
  const w = wiki.mergeWiki({ entries: [] }, items, { gates: [] }).wiki;
  assert.equal(w.entries.length, 2);
  const reset = w.entries.find((e) => e.commands.includes('npm run db:reset'));
  assert.equal(reset.counts.down, 2);
});

test('entries link the gates that match their commands and are retired, not deleted, when their lessons go', () => {
  const items = wiki.rawFromLessons([down('m1', '2026-12-01T10:00:00Z', RESET, 'npm run db:reset')]);
  const gates = [{ id: 'auto-npm-run-db-reset', pattern: 'npm run db:reset', action: 'block' }, { id: 'other', pattern: 'git push', action: 'warn' }];
  const w = wiki.mergeWiki({ entries: [] }, items, { gates }).wiki;
  assert.deepEqual(w.entries[0].rules, [{ id: 'auto-npm-run-db-reset', action: 'block' }]);
  const gone = wiki.mergeWiki(w, [], { gates }).wiki;
  assert.equal(gone.entries.length, 1);
  assert.equal(gone.entries[0].status, 'retired');
  assert.match(wiki.renderSkill(gone), /No proven lessons yet/);
});

test('a lesson too thin for a fresh session stays draft and out of the skill', () => {
  const items = wiki.rawFromLessons([down('t', '2026-12-01T10:00:00Z', 'bad', null)]);
  const w = wiki.mergeWiki({ entries: [] }, items, { gates: [] }).wiki;
  assert.equal(w.entries[0].status, 'draft');
  assert.doesNotMatch(wiki.renderSkill(w), /### bad/);
});

test('the skill is valid Agent Skills frontmatter, redacts secrets and home paths', () => {
  // Built at runtime so secret scanners don't flag a fake token in the source.
  const fakeToken = ['gh', 'p_', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('');
  const text = `thumbs down: you ran curl with token ${fakeToken} from /home/alice/app. Never paste tokens into commands.`;
  const w = wiki.mergeWiki({ entries: [] }, wiki.rawFromLessons([down('s', '2026-12-01T10:00:00Z', text, 'curl -H x https://api.example.com')]), { gates: [] }).wiki;
  const skill = wiki.renderSkill(w);
  assert.match(skill, /^---\nname: thumbgate-lessons\ndescription: "[^\n]+"\n---\n/);
  assert.ok(!skill.includes(fakeToken), 'the token is redacted');
  assert.doesNotMatch(skill, /\/home\/alice/);
});

test('recovered failures seen in two sessions become a known-fix entry', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-wiki-rec-'));
  const row = (sid) => ({ sessionId: sid, rejected: 'npm tset', chosen: 'npm test', rejectedKey: 'npm tset', chosenKey: 'npm test', error: 'Unknown command: "tset"', timestamp: '2026-12-01T10:00:00Z' });
  fs.writeFileSync(path.join(dir, 'recovery-pairs.jsonl'), `${JSON.stringify(row('s1'))}\n${JSON.stringify(row('s2'))}\n`);
  const items = wiki.rawFromRecoveries(dir);
  assert.equal(items.length, 1);
  const w = wiki.mergeWiki({ entries: [] }, items, { gates: [] }).wiki;
  assert.equal(w.entries[0].kind, 'recovery');
  assert.equal(w.entries[0].status, 'proven');
  assert.match(wiki.renderSkill(w), /## Known fixes\n\n- Use `npm test` instead/);
});

test('`thumbgate wiki --skills` writes the wiki, pages and the skill; session refresh is opt-in', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-wiki-cli-'));
  const feedbackDir = path.join(cwd, '.thumbgate');
  fs.mkdirSync(feedbackDir, { recursive: true });
  const projectKey = require('../scripts/project-identity').resolveLocalProject(cwd).projectKey;
  const row = (r) => `${JSON.stringify({ ...r, projectKey })}\n`;
  fs.writeFileSync(path.join(feedbackDir, 'memory-log.jsonl'), row(down('m1', '2026-12-01T10:00:00Z', RESET, 'npm run db:reset')));
  const env = { ...process.env, THUMBGATE_FEEDBACK_DIR: feedbackDir, HOME: cwd, THUMBGATE_NO_TELEMETRY: '1' };
  assert.equal(wiki.refreshExisting({ cwd, feedbackDir, env }), null, 'nothing runs before the person runs `thumbgate wiki`');
  const r = spawnSync(process.execPath, [CLI, 'wiki', '--skills'], { cwd, env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Lesson wiki: 1 entries \(1 proven/);
  assert.ok(fs.existsSync(path.join(feedbackDir, 'wiki', 'wiki.json')));
  assert.ok(fs.existsSync(path.join(feedbackDir, 'wiki', 'index.md')));
  const skillFile = path.join(cwd, '.claude', 'skills', 'thumbgate-lessons', 'SKILL.md');
  assert.match(fs.readFileSync(skillFile, 'utf8'), /Never run npm run db:reset unless I ask/);
  fs.appendFileSync(path.join(feedbackDir, 'memory-log.jsonl'), row(down('m2', '2026-12-02T10:00:00Z', 'thumbs down: you ran npm run db:reset again. Always back up the seed before a reset.', 'npm run db:reset')));
  const refreshed = wiki.refreshExisting({ cwd, feedbackDir, env });
  assert.equal(refreshed.updated, 1);
  assert.equal(refreshed.skills[0].changed, true);
  assert.match(fs.readFileSync(skillFile, 'utf8'), /Always back up the seed before a reset/);
  assert.equal(wiki.refreshExisting({ cwd, feedbackDir, env: { ...env, THUMBGATE_LESSON_WIKI: 'off' } }), null);
});
