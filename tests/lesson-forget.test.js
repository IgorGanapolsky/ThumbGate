'use strict';

// `thumbgate forget` (scripts/lesson-forget.js): a lesson goes with everything built on it, on a person's word only.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const forget = require('../scripts/lesson-forget');
const wiki = require('../scripts/lesson-wiki');

const CLI = path.join(__dirname, '..', 'bin', 'cli.js');
const RESET = 'you ran npm run db:reset without asking and it wiped my seed data. Never run npm run db:reset unless I ask for it.';
const CLEAN = 'you ran git clean -fdx and deleted my env files. Never run git clean -fdx here.';

function lesson(id, text, command) {
  return { id, timestamp: '2026-12-01T10:00:00Z', signal: 'negative', reviewOrigin: 'human', title: `MISTAKE: ${text.slice(0, 60)}`, content: `What went wrong: ${text}`, lastAction: { tool: 'Bash', command } };
}

function store() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-forget-'));
  const jsonl = (name, rows) => fs.writeFileSync(path.join(dir, name), `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
  jsonl('feedback-log.jsonl', [{ id: 'fb_1', signal: 'down', context: RESET }, { id: 'fb_2', signal: 'down', context: CLEAN }]);
  jsonl('memory-log.jsonl', [{ ...lesson('mem_1', RESET, 'npm run db:reset'), sourceFeedbackId: 'fb_1' }, { ...lesson('mem_2', CLEAN, 'git clean -fdx'), sourceFeedbackId: 'fb_2' }]);
  const built = wiki.buildWiki({ cwd: dir, feedbackDir: dir, lessons: [lesson('mem_1', RESET, 'npm run db:reset'), lesson('mem_2', CLEAN, 'git clean -fdx')] });
  return { dir, built };
}

const read = (dir, name) => fs.readFileSync(path.join(dir, name), 'utf8');

test('dry run lists every store a lesson touches and deletes nothing', () => {
  const { dir } = store();
  const p = forget.plan({ feedbackDir: dir, target: 'db:reset' });
  assert.equal(p.perLog.find((l) => l.name === 'feedback-log.jsonl').remove.length, 1);
  assert.equal(p.perLog.find((l) => l.name === 'memory-log.jsonl').remove.length, 1);
  assert.equal(p.wiki.length, 1);
  assert.equal(p.wiki[0].dropped.length, 1);
  assert.match(forget.render(p), /feedback-log\.jsonl: 1 line/);
  assert.match(read(dir, 'feedback-log.jsonl'), /fb_1/);
});

test('apply removes the thumb, the memory record and the wiki entry and page, and keeps unrelated lessons', () => {
  const { dir, built } = store();
  const slug = built.wiki.entries.find((e) => e.commands.includes('npm run db:reset')).slug;
  const counts = forget.apply(forget.plan({ feedbackDir: dir, target: 'fb_1' }), { cwd: dir });
  assert.equal(counts.logLines, 2);
  assert.doesNotMatch(read(dir, 'feedback-log.jsonl'), /fb_1|db:reset/);
  assert.match(read(dir, 'feedback-log.jsonl'), /fb_2/);
  assert.doesNotMatch(read(dir, 'memory-log.jsonl'), /mem_1/);
  const left = wiki.loadWiki(dir, dir);
  assert.equal(left.entries.length, 1);
  assert.deepEqual(left.entries[0].commands, ['git clean -fdx']);
  const paths = wiki.wikiPaths(dir, dir);
  assert.equal(fs.existsSync(path.join(paths.pages, `${slug}.md`)), false);
  assert.doesNotMatch(fs.readFileSync(paths.index, 'utf8'), /db:reset/);
});

test('the tombstone keeps hashed ids and counts, never the lesson text', () => {
  const { dir } = store();
  forget.apply(forget.plan({ feedbackDir: dir, target: 'db:reset' }), { cwd: dir, now: new Date('2026-12-07T20:00:00Z') });
  const tomb = read(dir, 'forgotten.jsonl');
  assert.doesNotMatch(tomb, /db:reset|fb_1|mem_1|wiped/);
  const row = JSON.parse(tomb.trim());
  assert.equal(row.at, '2026-12-07T20:00:00.000Z');
  assert.ok(row.idHashes.length >= 2 && row.logLines === 2);
});

test('an exported lesson skill is rewritten without the forgotten lesson', () => {
  const { dir, built } = store();
  wiki.exportSkills(built.wiki, { cwd: dir, target: 'claude' });
  const skill = path.join(dir, wiki.SKILL_TARGETS.claude);
  assert.match(fs.readFileSync(skill, 'utf8'), /db:reset/);
  const counts = forget.apply(forget.plan({ feedbackDir: dir, target: 'fb_1' }), { cwd: dir });
  assert.equal(counts.skillRefreshed, true);
  assert.doesNotMatch(fs.readFileSync(skill, 'utf8'), /db:reset/);
});

test('apply refuses outside an interactive terminal, and a wrong confirmation deletes nothing', async () => {
  const { dir } = store();
  const env = { THUMBGATE_FEEDBACK_DIR: dir };
  const out = [];
  assert.equal(await forget.run(['fb_1', '--apply'], { cwd: dir, env, out: (s) => out.push(s), isTty: false }), 3);
  assert.match(out.join('\n'), /interactive terminal/);
  assert.equal(await forget.run(['fb_1', '--apply'], { cwd: dir, env, out: (s) => out.push(s), isTty: true, confirm: async () => false }), 1);
  assert.match(read(dir, 'feedback-log.jsonl'), /fb_1/);
  assert.equal(await forget.run(['fb_1', '--apply'], { cwd: dir, env, out: (s) => out.push(s), isTty: true, confirm: async () => true }), 0);
  assert.doesNotMatch(read(dir, 'feedback-log.jsonl'), /fb_1/);
});

test('short or unmatched text matches nothing, so a vague word cannot wipe the store', () => {
  const { dir } = store();
  assert.equal(forget.plan({ feedbackDir: dir, target: 'ran' }).total, 0);
  assert.equal(forget.plan({ feedbackDir: dir, target: 'no such lesson anywhere' }).total, 0);
});

test('the CLI dry run works and --apply from a non-interactive shell exits 3', () => {
  const { dir } = store();
  const env = { ...process.env, THUMBGATE_FEEDBACK_DIR: dir, THUMBGATE_NO_TELEMETRY: '1' };
  const dry = spawnSync(process.execPath, [CLI, 'forget', 'fb_2', '--json'], { env, encoding: 'utf8' });
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(JSON.parse(dry.stdout.trim().split('\n').pop()).applied, false);
  const applied = spawnSync(process.execPath, [CLI, 'forget', 'fb_2', '--apply'], { env, encoding: 'utf8' });
  assert.equal(applied.status, 3);
  assert.match(read(dir, 'feedback-log.jsonl'), /fb_2/);
});
