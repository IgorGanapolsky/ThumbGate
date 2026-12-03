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
  assert.equal(w.entries[0].status, 'proven', 'the sensitive lesson must reach the skill for redaction to be tested');
  const skill = wiki.renderSkill(w);
  assert.match(skill, /Never paste tokens into commands/);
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
  const wp = wiki.wikiPaths(feedbackDir, cwd);
  assert.ok(wp.dir.startsWith(path.join(feedbackDir, 'wiki') + path.sep), 'one wiki folder per project');
  assert.ok(fs.existsSync(wp.file));
  assert.ok(fs.existsSync(wp.index));
  const skillFile = path.join(cwd, '.claude', 'skills', 'thumbgate-lessons', 'SKILL.md');
  assert.match(fs.readFileSync(skillFile, 'utf8'), /Never run npm run db:reset unless I ask/);
  fs.appendFileSync(path.join(feedbackDir, 'memory-log.jsonl'), row(down('m2', '2026-12-02T10:00:00Z', 'thumbs down: you ran npm run db:reset again. Always back up the seed before a reset.', 'npm run db:reset')));
  const refreshed = wiki.refreshExisting({ cwd, feedbackDir, env });
  assert.equal(refreshed.updated, 1);
  assert.equal(refreshed.skills[0].changed, true);
  assert.match(fs.readFileSync(skillFile, 'utf8'), /Always back up the seed before a reset/);
  assert.equal(wiki.refreshExisting({ cwd, feedbackDir, env: { ...env, THUMBGATE_LESSON_WIKI: 'off' } }), null);
});

test('when the newest correction is retired, the entry falls back to the active one (Codex review)', () => {
  const later = 'thumbs down: you ran npm run db:reset again. Always reset with --skip-seed.';
  const both = [down('m1', '2026-12-01T10:00:00Z', RESET, 'npm run db:reset'), down('m2', '2026-12-02T10:00:00Z', later, 'npm run db:reset')];
  const w = wiki.mergeWiki({ entries: [] }, wiki.rawFromLessons(both), { gates: [] }).wiki;
  assert.match(w.entries[0].do, /--skip-seed/);
  const retired = wiki.rawFromLessons([both[0], { ...both[1], demoted: true }]);
  const after = wiki.mergeWiki(w, retired, { gates: [] }).wiki.entries[0];
  assert.match(after.do, /^Never run npm run db:reset unless I ask/);
  assert.doesNotMatch(wiki.renderSkill({ entries: [after] }), /--skip-seed/);
});

test('a thumbs-up practice carries its "What worked" text into the skill (Codex review)', () => {
  const up = { id: 'u1', timestamp: '2026-12-01T10:00:00Z', signal: 'positive', reviewOrigin: 'human', title: 'SUCCESS: ran the migration dry-run first', content: 'What worked: Run `npm run db:migrate -- --dry-run` before every migration and paste the plan for review.' };
  const w = wiki.mergeWiki({ entries: [] }, wiki.rawFromLessons([up]), { gates: [] }).wiki;
  assert.equal(w.entries[0].kind, 'practice');
  assert.match(w.entries[0].do, /--dry-run/);
  assert.match(wiki.renderSkill(w), /## Do[\s\S]*--dry-run/);
});

test('recovery pairs from another project in a shared store are left out (Codex review)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-wiki-scope-'));
  const here = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-wiki-here-'));
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-wiki-other-'));
  const row = (sid, cwd) => ({ sessionId: sid, cwd, rejected: 'npm tset', chosen: 'npm test', rejectedKey: 'npm tset', chosenKey: 'npm test', timestamp: '2026-12-01T10:00:00Z' });
  fs.writeFileSync(path.join(dir, 'recovery-pairs.jsonl'), [row('s1', other), row('s2', other)].map((r) => JSON.stringify(r)).join('\n') + '\n');
  assert.equal(wiki.rawFromRecoveries(dir, { cwd: here }).length, 0);
  assert.equal(wiki.rawFromRecoveries(dir, { cwd: other }).length, 1);
});

test('a wiki that no longer parses is left alone, never replaced by an empty one (CodeRabbit review)', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-wiki-bad-'));
  const feedbackDir = path.join(cwd, '.thumbgate');
  const wp = wiki.wikiPaths(feedbackDir, cwd);
  fs.mkdirSync(wp.dir, { recursive: true });
  fs.writeFileSync(wp.file, '{"entries": [ {"notes": "keep me" ,, ] }');
  assert.throws(() => wiki.loadWiki(feedbackDir, cwd), SyntaxError);
  assert.equal(wiki.refreshExisting({ cwd, feedbackDir, env: process.env }), null);
  assert.match(fs.readFileSync(wp.file, 'utf8'), /keep me/);
});

test('two projects sharing one feedback store keep separate wikis (CodeRabbit review)', () => {
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-wiki-store-'));
  const a = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-wiki-a-'));
  const b = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-wiki-b-'));
  assert.notEqual(wiki.wikiPaths(store, a).file, wiki.wikiPaths(store, b).file);
});

test('`--skills agents` (separate operand) writes the .agents skill; an unknown target is refused (CodeRabbit review)', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-wiki-op-'));
  const env = { ...process.env, THUMBGATE_FEEDBACK_DIR: path.join(cwd, '.thumbgate'), HOME: cwd };
  const lines = [];
  assert.equal(wiki.run(['--skills', 'agents'], { cwd, env, out: (t) => lines.push(t) }), 0);
  assert.ok(fs.existsSync(path.join(cwd, '.agents', 'skills', 'thumbgate-lessons', 'SKILL.md')));
  assert.ok(!fs.existsSync(path.join(cwd, '.claude', 'skills', 'thumbgate-lessons', 'SKILL.md')));
  assert.equal(wiki.run(['--skills', 'cursor'], { cwd, env, out: (t) => lines.push(t) }), 1);
});

test('a text-only entry that gains a command keeps other commands out (CodeRabbit review)', () => {
  const said = 'you deleted my local seed files without asking me first';
  const items = wiki.rawFromLessons([
    down('t1', '2026-12-01T10:00:00Z', `thumbs down: ${said}. Never delete seed files.`, null),
    down('t2', '2026-12-01T11:00:00Z', `thumbs down: ${said} again. Never delete seed files.`, 'rm -rf seed'),
    down('t3', '2026-12-01T12:00:00Z', `thumbs down: ${said} once more. Never delete seed files.`, 'git clean -fdx'),
  ]);
  const w = wiki.mergeWiki({ entries: [] }, items, { gates: [] }).wiki;
  assert.equal(w.entries.length, 2);
  assert.deepEqual(w.entries.map((e) => e.commands).sort(), [['git clean -fdx'], ['rm -rf seed']]);
});

test('a recovery seen in a third session refreshes its count without a new source (CodeRabbit review)', () => {
  const item = (sessions, at) => ({ id: 'recovery:x', at, signal: 'recovery', origin: 'recovery', command: 'npm tset', chosen: 'npm test', sessions, title: 'When npm tset fails, use npm test', mistake: 'npm tset failed', fix: `Use npm test instead (worked in ${sessions} sessions)`, text: '', active: true });
  const w1 = wiki.mergeWiki({ entries: [] }, [item(2, '2026-12-01T10:00:00Z')], { gates: [] }).wiki;
  const r = wiki.mergeWiki(w1, [item(3, '2026-12-02T10:00:00Z')], { gates: [] });
  const e = r.wiki.entries[0];
  assert.equal(e.sources.length, 1);
  assert.equal(e.counts.recovered, 3);
  assert.equal(e.lastSeen, '2026-12-02T10:00:00Z');
  assert.match(e.do, /3 sessions/);
});

test('a recovery whose last error changes refreshes the entry error text (CodeRabbit review)', () => {
  const item = (err) => ({ id: 'recovery:y', at: '2026-12-01T10:00:00Z', signal: 'recovery', origin: 'recovery', command: 'npm tset', chosen: 'npm test', sessions: 2, title: 'When npm tset fails, use npm test', mistake: `npm tset failed: ${err}`, fix: 'Use npm test instead (worked in 2 sessions)', text: '', active: true });
  const w1 = wiki.mergeWiki({ entries: [] }, [item('missing script')], { gates: [] }).wiki;
  const e = wiki.mergeWiki(w1, [item('ENOENT package.json')], { gates: [] }).wiki.entries[0];
  assert.equal(e.sources.length, 1);
  assert.match(e.avoid, /ENOENT package\.json/);
});

// Contradiction invalidation (Hatchery, "The bitter lesson for agent memory", Dec 2026): a newer opposite thumb on the
// same command invalidates the older entry and links to the event that did it.
function upOn(id, at, command, worked) {
  return { id, timestamp: at, signal: 'positive', reviewOrigin: 'human', title: `SUCCESS: ${worked.slice(0, 60)}`, content: `What worked: ${worked}`, lastAction: { tool: 'Bash', command } };
}
const SEED_OK = 'Run npm run db:reset in this sandbox before each test run; the seed is regenerated by the fixture loader.';

test('a newer thumbs-up on the same command contests the older thumbs-down and keeps it out of the skill', () => {
  const gates = [{ id: 'auto-npm-run-db-reset', pattern: 'npm run db:reset', action: 'block' }];
  const items = wiki.rawFromLessons([
    down('m1', '2026-12-01T10:00:00Z', RESET, 'npm run db:reset'),
    upOn('u1', '2026-12-02T10:00:00Z', 'npm run db:reset', SEED_OK),
  ]);
  const w = wiki.mergeWiki({ entries: [] }, items, { gates }).wiki;
  const mistake = w.entries.find((e) => e.kind === 'mistake');
  const practice = w.entries.find((e) => e.kind === 'practice');
  assert.equal(mistake.status, 'contested');
  assert.deepEqual(mistake.contestedBy, { entry: practice.id, source: 'u1', signal: 'up', at: '2026-12-02T10:00:00Z' });
  assert.equal(practice.status, 'proven');
  assert.deepEqual(mistake.rules, [{ id: 'auto-npm-run-db-reset', action: 'block' }], 'the gate link is kept; gates are never changed');
  const skill = wiki.renderSkill(w);
  assert.doesNotMatch(skill, /## Don't/);
  assert.match(skill, /## Do[\s\S]*fixture loader/);
  assert.match(wiki.renderPage(mistake), /contested: a newer thumbs-up .*u1.*review the gate/);
  const s = wiki.summarize(w);
  assert.equal(s.contested, 1);
  assert.equal(s.contestedWithGate, 1);
});

test('a newer thumbs-down on the same command contests the older thumbs-up; a tie keeps the mistake', () => {
  const newerDown = wiki.mergeWiki({ entries: [] }, wiki.rawFromLessons([
    upOn('u1', '2026-12-01T10:00:00Z', 'npm run db:reset', SEED_OK),
    down('m1', '2026-12-02T10:00:00Z', RESET, 'npm run db:reset'),
  ]), { gates: [] }).wiki;
  assert.equal(newerDown.entries.find((e) => e.kind === 'practice').status, 'contested');
  assert.equal(newerDown.entries.find((e) => e.kind === 'mistake').status, 'proven');
  const tie = wiki.mergeWiki({ entries: [] }, wiki.rawFromLessons([
    upOn('u1', '2026-12-01T10:00:00Z', 'npm run db:reset', SEED_OK),
    down('m1', '2026-12-01T10:00:00Z', RESET, 'npm run db:reset'),
  ]), { gates: [] }).wiki;
  assert.equal(tie.entries.find((e) => e.kind === 'mistake').status, 'proven');
  assert.equal(tie.entries.find((e) => e.kind === 'practice').status, 'contested');
});

test('retiring the newer thumb clears the contest; different commands never contest each other', () => {
  const both = [down('m1', '2026-12-01T10:00:00Z', RESET, 'npm run db:reset'), upOn('u1', '2026-12-02T10:00:00Z', 'npm run db:reset', SEED_OK)];
  const w = wiki.mergeWiki({ entries: [] }, wiki.rawFromLessons(both), { gates: [] }).wiki;
  const cleared = wiki.mergeWiki(w, wiki.rawFromLessons([both[0]]), { gates: [] }).wiki;
  const mistake = cleared.entries.find((e) => e.kind === 'mistake');
  assert.equal(mistake.status, 'proven');
  assert.equal(mistake.contestedBy, undefined);
  const apart = wiki.mergeWiki({ entries: [] }, wiki.rawFromLessons([
    down('m1', '2026-12-01T10:00:00Z', RESET, 'npm run db:reset'),
    upOn('u1', '2026-12-02T10:00:00Z', 'npm run db:seed', 'Run npm run db:seed after every reset so the fixtures are back.'),
  ]), { gates: [] }).wiki;
  assert.ok(apart.entries.every((e) => e.status === 'proven'));
});

test('the skill description starts with an imperative "Use when" trigger naming the commands (FrontierMemory 1.0)', () => {
  const w = wiki.mergeWiki({ entries: [] }, wiki.rawFromLessons([down('m1', '2026-12-01T10:00:00Z', RESET, 'npm run db:reset')]), { gates: [] }).wiki;
  const desc = /\ndescription: "([^\n]+)"\n/.exec(wiki.renderSkill(w))[1];
  assert.match(desc, /^Use when a task runs or edits any of: npm run db:reset/);
  assert.match(wiki.renderSkill({ entries: [] }), /\ndescription: "Use when you are about to run a shell command/);
});
