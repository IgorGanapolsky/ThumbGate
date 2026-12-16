'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const PROJECT_ROOT = path.resolve(__dirname, '..');

function gitLsFiles(patterns = []) {
  return execFileSync('git', ['ls-files', '--cached', '-z', '--', ...patterns], {
    cwd: PROJECT_ROOT,
    encoding: 'utf8',
  }).split('\0').filter(Boolean);
}

test('public repo excludes agent scratchpads and local runtime state', () => {
  const tracked = gitLsFiles([
    '.claude/implementation-notes/*',
    '.claude/ralph/*',
    '.claude/memory/feedback/*',
    '.claude/*.lock',
  ]).filter((file) => fs.existsSync(path.join(PROJECT_ROOT, file)));

  const allowed = new Set(['.claude/memory/feedback/.gitkeep']);
  const leaked = tracked.filter((file) => !allowed.has(file));
  assert.deepEqual(leaked, [], `tracked private/operator artifacts must be removed: ${leaked.join(', ')}`);
});

test('public repo does not ship the retired social-engagement workflow', () => {
  assert.equal(
    fs.existsSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'social-engagement-hourly.yml')),
    false,
    'public scheduled/manual social-engagement workflow exposes growth automation and should stay private',
  );
});

test('public repo blocks reputation-damaging internal scratchpad phrases', () => {
  const files = gitLsFiles();
  const blocked = [
    /CEO frustrated with months of engineering and \$0 revenue/i,
    /Task 4:\s*High-ROI Content Package/i,
    /Draft ready-to-post content for Reddit, HN, and Discord/i,
  ];
  const hits = [];

  for (const file of files) {
    if (file === 'tests/public-repo-hygiene.test.js') continue;
    const abs = path.join(PROJECT_ROOT, file);
    if (!fs.existsSync(abs) || fs.statSync(abs).isDirectory()) continue;
    let text = '';
    try {
      text = fs.readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    for (const pattern of blocked) {
      if (pattern.test(text)) hits.push(`${file}: ${pattern}`);
    }
  }

  assert.deepEqual(hits, [], `public repo contains internal scratchpad phrasing: ${hits.join('; ')}`);
});

function misplacedFiles(files) {
  assert.ok(files.length, 'Cannot check repository hygiene against an empty Git index');
  return files.filter((file) => {
    const parts = file.split('/');
    const name = parts.pop();
    return /^(?:gate-program\.md|reports|scripts\/content-engine\/output)(?:\/|$)/.test(file)
      || parts.some((part) => ['node_modules', '__pycache__', '.pytest_cache', 'playwright-report', 'test-results'].includes(part))
      || name === '.DS_Store'
      || /\.(?:tmp|log|bak|orig|rej|swp|pyc)$/i.test(name);
  });
}

test('tracked files stay out of local output and retired paths', () => {
  const misplaced = misplacedFiles(gitLsFiles());
  assert.deepEqual(misplaced, [],
    'Move durable material to its owning directory. Keep generated output in ignored reports/ or a temporary directory.\n' +
    JSON.stringify(misplaced));
});

test('hygiene checks recognize exact paths, nested clutter and unusual filenames', () => {
  const valid = ['specs/gate-program.md', 'evals/harnesses/demo.md', 'docs/reports/guide.md',
    'tests/test-results.test.js', 'scripts/content-engine/output-format.js', 'docs/catalog.md'];
  const stray = ['gate-program.md', 'reports/result.json',
    'scripts/content-engine/output/post.md', 'docs/.DS_Store', 'a/node_modules/pkg/a.js',
    'tests/.pytest_cache/README.md', 'a/__pycache__/code', 'src/code.pyc', 'x/test-results/1.png',
    'x/playwright-report/index.html', 'docs/debug\ncopy.log', 'file.TMP', 'src/main.js.orig',
    'src/main.js.rej', 'src/main.js.bak', 'src/.main.swp'];
  assert.deepEqual(misplacedFiles([...stray, ...valid]), stray);
  assert.throws(() => misplacedFiles([]), /empty Git index/);
});

test('LinkedIn preview writes nothing and generated drafts stay under ignored reports', (t) => {
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'tg-draft-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const script = 'scripts/content-engine/linkedin-content-generator.js';
  for (const file of [script, 'config/gates/default.json']) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.copyFileSync(path.join(PROJECT_ROOT, file), path.join(root, file));
  }
  execFileSync(process.execPath, [script, '--preview'], { cwd: root });
  assert.equal(fs.existsSync(path.join(root, 'reports')), false);
  execFileSync(process.execPath, [script], { cwd: root });
  assert.equal(fs.existsSync(path.join(root, 'scripts/content-engine/output')), false);
  const drafts = fs.readdirSync(path.join(root, 'reports/content-engine'));
  assert.equal(drafts.length, 1);
  assert.match(drafts[0], /^linkedin-posts-\d{4}-\d{2}-\d{2}\.md$/);
  execFileSync('git', ['check-ignore', '--no-index', '--quiet', 'reports/content-engine/' + drafts[0]], { cwd: PROJECT_ROOT });
});

test('agent entry points share one repository protocol and both local skills', () => {
  const read = (file) => fs.readFileSync(path.join(PROJECT_ROOT, file), 'utf8');
  const protocol = 'docs/agents/session-protocol.md';
  for (const file of ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md']) {
    assert.ok(read(file).includes(protocol), file + ' must link to the shared protocol');
  }
  for (const name of ['thumbgate-repo-hygiene', 'thumbgate-work-ownership']) {
    const skill = '.agents/skills/' + name + '/SKILL.md';
    assert.ok(read(protocol).includes(skill), 'Missing skill link for ' + name);
    assert.ok(read(skill).startsWith('---\nname: ' + name + '\ndescription: '), 'Invalid skill metadata for ' + name);
  }
});
