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
    return /^(?:reports|scripts\/content-engine\/output)(?:\/|$)/.test(file)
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
  const valid = ['gate-program.md', 'evals/harnesses/demo.md', 'docs/reports/guide.md',
    'tests/test-results.test.js', 'scripts/content-engine/output-format.js', 'docs/catalog.md'];
  const stray = ['reports/result.json',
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

test('agent entry points lead to the shared protocol and actionable checks', () => {
  const read = (file) => fs.readFileSync(path.join(PROJECT_ROOT, file), 'utf8');
  const protocol = 'docs/agents/session-protocol.md';
  const section = 'mandatory-repository-checks';
  const rules = read(protocol);
  const checks = rules.split(/^## Mandatory repository checks$/m)[1]?.split(/^## /m)[0];
  assert.ok(checks, 'Missing mandatory checks section');
  const linkTargets = text => [...text.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)].map(m => m[1]);
  for (const file of ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md', 'CONTRIBUTING.md', 'docs/agents/agent-coordination.md',
    '.agents/skills/thumbgate-board-loop/SKILL.md']) {
    const targets = linkTargets(read(file)).map(target => path.posix.join(path.posix.dirname(file), target));
    assert.ok(targets.includes(protocol + '#' + section), file);
  }
  const linked = linkTargets(checks).map(target => path.posix.join(path.posix.dirname(protocol), target));
  assert.ok(linked.includes('docs/ops/ship-pipeline.md'));
  assert.match(read('docs/ops/ship-pipeline.md'), /ship-gate\.yml/);
  const commands = {
    'thumbgate-repo-hygiene': ['git ls-tree --name-only HEAD', 'git ls-files --others --exclude-standard',
      'node --test tests/public-repo-hygiene.test.js', 'node --test tests/root-entries.test.js'],
    'thumbgate-work-ownership': ['gh pr view "$n" --repo "$repo" --json body | node .agents/skills/thumbgate-work-ownership/read-owner.js', 'gh pr checks "$n"', 'git merge-base --is-ancestor "$merge_sha"',
      'gh run list --repo "$repo" --commit "$merge_sha"'],
  };
  for (const [name, expected] of Object.entries(commands)) {
    const skill = '.agents/skills/' + name + '/SKILL.md';
    assert.ok(linked.includes(skill), 'Missing protocol link to ' + name);
    const body = read(skill);
    assert.ok(body.startsWith('---\nname: ' + name + '\ndescription: '), name);
    const examples = [...body.matchAll(/^```sh\n([\s\S]+?)^```$/gm)].map(m => m[1]).join('\n');
    for (const command of expected) assert.ok(examples.includes(command), name + ' missing ' + command);
    // Check the documented local commands against the actual index without executing Markdown.
    for (const [, file] of examples.matchAll(/^node (?:--test )?([\w./-]+\.js)$/gm)) {
      assert.ok(gitLsFiles([file]).includes(file), name + ' points to missing ' + file);
    }
  }
});

test('the ownership fallback discloses one public alias or reports an unverified owner', () => {
  const file = '.agents/skills/thumbgate-work-ownership/read-owner.js';
  assert.deepEqual(gitLsFiles([file]), [file]);
  const parse = body => execFileSync(process.execPath, [file], {
    cwd: PROJECT_ROOT, input: JSON.stringify({ body }), encoding: 'utf8',
  }).trim();
  assert.equal(parse('Notes\r\nAgent-Owner: Codex\r\nMore notes'), 'codex');
  for (const body of [null, 'No declaration', 'Agent-Owner: unclaimed',
    'Agent-Owner: codex\nagent-owner: other', 'Agent-Owner: /tmp/example']) {
    assert.equal(parse(body), 'Owner unverified');
  }
});

test('board summaries keep the inventory and action limits', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.grok/workflows/thumbgate-board-hygiene.rhai'), 'utf8');
  // Read only the two literal maps without launching the workflow or its agents.
  const schemas = [...workflow.matchAll(/let (inventory_schema|act_schema) = (#\{[\s\S]*?\n\});/g)];
  assert.equal(schemas.length, 2);
  const limits = {};
  for (const [, , literal] of schemas) {
    const schema = JSON.parse(literal.replace(/#\{/g, '{').replace(/,\s*}/g, '}'));
    if (schema.properties.issues_open) {
      assert.ok(schema.required.includes('omitted_count'));
      assert.deepEqual(schema.properties.omitted_count, { type: 'integer', minimum: 0 });
    }
    for (const [name, field] of Object.entries(schema.properties)) {
      if (field.type !== 'array') continue;
      assert.ok(schema.required.includes(name));
      assert.equal(field.items.type, 'string');
      limits[name] = field.maxItems;
    }
  }
  assert.deepEqual(limits, { behind: 20, dirty: 20, ready: 10, issues_open: 10, actions: 12 });
});
