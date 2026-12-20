'use strict';

// Local code graph + token-savings benchmark (Google Cloud "code graph" idea,
// adapted to zero-dependency local execution: no database, no network, $0).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const cg = require('../scripts/local-code-graph');

const ROOT = path.join(__dirname, '..');

function writeTree(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-code-graph-'));
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
  return dir;
}

test('stripComments blanks comments but keeps strings and line numbers', () => {
  const src = "const a = 1; // require('./ghost')\nconst s = 'http://x/*y*/';\n/* require('./ghost2') */\nconst t = `tpl // not comment`;\n";
  const out = cg.stripComments(src);
  assert.equal(out.length, src.length);
  assert.equal(out.split('\n').length, src.split('\n').length);
  assert.ok(!out.includes('ghost'));
  assert.ok(out.includes('http://x/*y*/'));
  assert.ok(out.includes('tpl // not comment'));
});

test('builds exact import edges, symbols and 1/2-hop neighborhoods on a fixture repo', () => {
  const dir = writeTree({
    'scripts/a.js': [
      "const b = require('./b');",
      "const c = require(path.join(__dirname, 'c'));",
      "// const ghost = require('./ghost');",
      "const fs = require('fs');",
      'function helper() {}',
      'function runA() { return b.runB(); }',
      'module.exports = { runA };',
    ].join('\n'),
    'scripts/b.js': "const d = require('./d.js');\nfunction runB() {}\nexports.runB = runB;\n",
    'scripts/c.js': 'module.exports = {};\n',
    'scripts/d.js': 'module.exports = {};\n',
    'scripts/ghost.js': 'module.exports = {};\n',
    'scripts/e.js': "const a = require('./a');\n",
    'tests/a.test.js': "const { runA } = require('../scripts/a');\n",
    'tests/e.test.js': "require('../scripts/e');\n",
  });
  try {
    const g = cg.buildGraph({ root: dir, dirs: ['scripts', 'tests'] });
    assert.deepEqual(g.nodes['scripts/a.js'].deps, ['scripts/b.js', 'scripts/c.js']);
    assert.deepEqual(g.nodes['scripts/a.js'].external, ['fs']);
    assert.deepEqual(g.reverse['scripts/a.js'], ['scripts/e.js', 'tests/a.test.js']);
    assert.ok(!g.nodes['scripts/a.js'].deps.includes('scripts/ghost.js'), 'commented-out require must not create an edge');

    const runA = g.nodes['scripts/a.js'].symbols.find((s) => s.name === 'runA');
    assert.ok(runA && runA.exported, 'runA should be detected as an exported symbol');
    assert.equal(runA.line, 6);
    const helper = g.nodes['scripts/a.js'].symbols.find((s) => s.name === 'helper');
    assert.ok(helper && !helper.exported);

    const nb = cg.neighborhood(g, 'scripts/a.js', 2);
    assert.deepEqual(nb.dependencies, [['scripts/b.js', 'scripts/c.js'], ['scripts/d.js']]);
    assert.deepEqual(nb.callers, [['scripts/e.js', 'tests/a.test.js'], ['tests/e.test.js']]);
    assert.deepEqual(nb.impactedTests, ['tests/a.test.js', 'tests/e.test.js']);
    assert.equal(cg.neighborhood(g, 'a', 1).target, 'scripts/a.js', 'basename lookup resolves a unique module');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

let realGraph;
function graph() {
  if (!realGraph) realGraph = cg.buildGraph({ root: ROOT });
  return realGraph;
}

test('real ThumbGate graph: scripts/security-baseline.js dependencies and callers are accurate', () => {
  const g = graph();
  assert.ok(g.files.length > 1000, `expected a repo-wide index, got ${g.files.length} files`);
  const nb = cg.neighborhood(g, 'scripts/security-baseline.js', 2);

  // 1-hop dependencies: the lazy requires inside security-baseline.js.
  for (const dep of ['scripts/block-log.js', 'scripts/mcp-pin.js', 'scripts/secret-scanner.js']) {
    assert.ok(nb.dependencies[0].includes(dep), `missing 1-hop dependency ${dep}`);
  }
  // 2-hop: mcp-pin.js -> person-approval.js.
  assert.ok(nb.dependencies[1].includes('scripts/person-approval.js'), 'missing 2-hop dependency person-approval.js');

  // 1-hop callers: every runtime module that requires security-baseline.
  for (const caller of [
    'scripts/gate-check-core.js',
    'scripts/hook-pre-tool-use.js',
    'scripts/gates-engine.js',
    'scripts/admin-override.js',
    'scripts/read-only-fast-path.js',
    'scripts/cursor-shell-gate.js',
    'src/integrations/entire-plugin.js',
    'tests/security-baseline.test.js',
  ]) {
    assert.ok(nb.callers[0].includes(caller), `missing 1-hop caller ${caller}`);
  }
  // Files that only mention the name in comments/strings are not callers.
  for (const notCaller of ['scripts/audit-trail.js', 'scripts/intervention-policy.js', 'scripts/person-approval.js']) {
    assert.ok(!nb.callers[0].includes(notCaller), `${notCaller} only mentions security-baseline, must not be a caller`);
  }
  assert.ok(nb.callers[1].includes('bin/cli.js'), 'bin/cli.js should be a 2-hop caller');
  assert.ok(nb.impactedTests.includes('tests/security-baseline.test.js'));
  assert.ok(nb.exports.some((e) => e.startsWith('evaluateSecurityBaseline@')));

  // Cross-check every graph caller really loads the module.
  for (const caller of nb.callers[0]) {
    const src = cg.stripComments(fs.readFileSync(path.join(ROOT, caller), 'utf8'));
    assert.match(src, /security-baseline/, `${caller} recorded as caller but does not load security-baseline`);
  }
});

test('token-savings benchmark: graph neighborhood vs brute-force reading all scripts/*.js', () => {
  const g = graph();
  const targets = ['scripts/security-baseline.js', 'scripts/hook-pre-tool-use.js', 'scripts/mcp-pin.js', 'scripts/gates-engine.js'];
  const rows = cg.measureSavings(g, targets, 2);
  const corpus = rows[0].bruteForceBytes;
  assert.ok(corpus > 5_000_000, `scripts/*.js corpus unexpectedly small: ${corpus}`);

  for (const r of rows) {
    console.log(`[code-graph-savings] ${r.target}: brute-force ${r.bruteForceFiles} files / ${r.bruteForceBytes} B (~${r.bruteForceTokensEst} tok); ` +
      `answer ${r.answerBytes} B (-${r.reductionPctAnswerOnly}%); answer+1-hop sources ${r.oneHopFiles} files / ${r.graphBytes} B (-${r.reductionPctGraphPlusOneHop}%, ~${r.graphTokensEst} tok); ` +
      `2-hop neighborhood sources ${r.neighborhoodFiles} files / ${r.neighborhoodBytes} B (-${r.reductionPctNeighborhoodSources}%)`);
    assert.ok(r.answerBytes < r.bruteForceBytes * 0.01, `${r.target}: neighborhood answer should be <1% of the brute-force corpus`);
    assert.ok(r.graphBytes < r.bruteForceBytes, `${r.target}: graph context must be smaller than brute force`);
  }

  const sb = rows.find((r) => r.target === 'scripts/security-baseline.js');
  assert.ok(sb.reductionPctGraphPlusOneHop >= 80, `security-baseline graph+1-hop reduction ${sb.reductionPctGraphPlusOneHop}% < 80%`);
  assert.ok(sb.reductionPctAnswerOnly >= 99, `security-baseline answer-only reduction ${sb.reductionPctAnswerOnly}% < 99%`);

  // Deterministic: rebuilding yields identical measurements.
  const again = cg.measureSavings(cg.buildGraph({ root: ROOT }), targets, 2).map(({ neighborhood, ...r }) => r);
  assert.deepEqual(again, rows.map(({ neighborhood, ...r }) => r));
});

test('CLI query prints the neighborhood without writing files', () => {
  const { spawnSync } = require('node:child_process');
  const res = spawnSync(process.execPath, [path.join(ROOT, 'scripts/local-code-graph.js'), 'query', 'scripts/security-baseline.js', '--hops', '1'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /^scripts\/security-baseline\.js/);
  assert.match(res.stdout, /callers hop 1/);
});
