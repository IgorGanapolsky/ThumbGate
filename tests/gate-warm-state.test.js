'use strict';

// The warm evaluator (scripts/gate-check-warm.js) reuses one process for many hook calls, so any
// module-level state the hook path keeps must give the verdict a new process would give.
// Design: docs/designs/2026-12-01-warm-gate-daemon.md, "Module state".

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeSandbox, sandboxEnv, buildInput, loadCorpus } = require('../scripts/gate-verdict-diff');

// Every piece of module-level mutable state the hook path loads, and why reusing it across
// requests gives the verdict a new process would. A new entry fails this test until it is
// classified here (and reset in scripts/gate-check-warm.js if it is not safe to keep).
const MODULE_STATE = {
  'scripts/project-identity.js:diskIdentityCache': 'keyed by path and file stamp',
  'scripts/project-identity.js:localProjectCache': 'reset per request',
  'scripts/project-scope.js:diskCacheLoaded': 'reset per request',
  'scripts/project-scope.js:diskCache': 'reset per request',
  'scripts/project-scope.js:CWD_CACHE': 'reset per request',
  'scripts/secret-scanner.js:cachedSonarInstalled': 'reset per request',
  'scripts/gates-engine.js:readOnlyToolCache': 'reset per request',
  'scripts/gates-engine.js:crossReviewLookup': 'test hook, never set on the hook path',
  'scripts/gates-engine.js:executableHashCache': 'keyed by path and file stamp',
  'scripts/gates-engine.js:PROVEN_LESSON_GATE_IDS': 'only grows (lesson checks, gate files): stricter, never looser',
  'scripts/gates-engine.js:HARD_DENY_GATE_KEYS': 'only grows (lesson checks, gate files): stricter, never looser',
  'scripts/gates-engine.js:gitToplevelCache': 'reset per request',
  'scripts/gates-engine.js:warnedInvalidGatePatterns': 'warn-once text on stderr, never in the verdict',
  'scripts/gates-engine.js:AGENT_IDENTITY_WARNED': 'audit-once note, never in the verdict',
  'scripts/hybrid-feedback-context.js:GUARD_NORM_TEXT_CACHE': 'WeakMap keyed by the object it describes',
  'scripts/audit-trail.js:catalogCache': 'keyed by catalog path',
  'scripts/entitlement.js:advisoryWarnings': 'warn-once text on stderr, never in the verdict',
  'scripts/action-receipts.js:signerCache': 'keyed by key path and file stamp',
  'scripts/action-receipts.js:mlDsaSupportCache': 'property of the Node binary',
  'scripts/action-receipts.js:mlDsaSignerCache': 'keyed by key path and file stamp',
  'scripts/action-receipts.js:mlDsaWarned': 'warn-once text on stderr, never in the verdict',
  'scripts/cli-telemetry.js:shippedGateIds': 'telemetry dedupe, never in the verdict',
  'scripts/vector-store.js:_lancedb': 'lazily loaded library',
  'scripts/vector-store.js:_lancedbLoader': 'lazily loaded library',
  'scripts/vector-store.js:_lastEmbeddingProfile': 'diagnostic, never in the verdict',
  'scripts/vector-store.js:_pipelineLoader': 'lazily loaded library',
  'scripts/vector-store.js:_geminiEmbedderForTests': 'test hook, never set on the hook path',
  'scripts/vector-store.js:_explicitVectorStoreEngine': 'test hook, never set on the hook path',
  'scripts/vector-store.js:_openaiEmbedderForTests': 'test hook, never set on the hook path',
  'scripts/vector-store.js:_pipelineCache': 'keyed by model id',
  'scripts/feedback-loop.js:lessonConnections': 'write-side bookkeeping, not read by gate-check',
  'scripts/feedback-loop.js:pendingBackgroundSideEffects': 'write-side bookkeeping, not read by gate-check',
};

test('every piece of module-level state on the hook path is classified', async () => {
  const root = path.join(__dirname, '..');
  const { evaluateInContext, PROCESS_CACHE_RESETS } = require('../scripts/gate-check-warm');
  const box = makeSandbox('state');
  try {
    const env = sandboxEnv(box);
    // Every corpus call (deny, allow, warn, secrets, self-protection, MCP), so lazily required
    // modules on those paths are loaded and scanned too.
    for (const c of loadCorpus().filter((entry) => !entry.op)) {
      await evaluateInContext({ input: buildInput(c, box), env, cwd: box.proj });
    }
  } finally {
    fs.rmSync(box.base, { recursive: true, force: true });
  }
  // What the scan matches (a static scan, so it has limits; see the design doc, "Module state"):
  // every top-level `let`/`var` name, and every top-level `const` holding a Map, Set, WeakMap,
  // object or array literal that the file mutates (a mutating method call, an index or property
  // assignment, `++`/`--`, or Object.assign onto it).
  const found = new Set();
  for (const file of Object.keys(require.cache)) {
    const rel = path.relative(root, file);
    if (!/^(scripts|src)\//.test(rel) || /gate-verdict-diff|gate-check-warm/.test(rel)) continue;
    const src = fs.readFileSync(file, 'utf8');
    for (const m of src.matchAll(/^(?:let|var)\s+([^;=]+?)\s*(?:=|;|$)/gm)) {
      for (const name of m[1].split(',')) if (/^[A-Za-z_$][\w$]*$/.test(name.trim())) found.add(`${rel}:${name.trim()}`);
    }
    for (const m of src.matchAll(/^const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:new\s+(?:Map|Set|WeakMap)\b|\{|\[)/gm)) {
      const name = m[1].replace(/\$/g, '\\$');
      const mutated = new RegExp(`(?:\\b${name}\\s*(?:\\.(?:add|set|clear|delete|push|pop|shift|unshift|splice)\\(|(?:\\[[^\\]]+\\]|\\.[\\w$]+)\\s*(?:=[^=>]|\\+\\+|--|[-+*|&]=))|Object\\.assign\\(\\s*${name}\\b)`);
      if (mutated.test(src)) found.add(`${rel}:${m[1]}`);
    }
  }
  const unclassified = [...found].filter((k) => !(k in MODULE_STATE));
  assert.deepEqual(unclassified, [], 'classify new module state in tests/gate-warm-state.test.js MODULE_STATE');
  // And the list holds nothing that no longer exists, so it cannot drift into a stale allowlist.
  const gone = Object.keys(MODULE_STATE).filter((k) => !found.has(k));
  assert.deepEqual(gone, [], 'remove entries that no longer exist from MODULE_STATE');
  // Everything marked "reset per request" really is reset by the warm evaluator.
  const resetModules = new Set(PROCESS_CACHE_RESETS.map(([mod]) => `scripts/${mod.slice(2)}.js`));
  for (const [key, why] of Object.entries(MODULE_STATE)) {
    if (why === 'reset per request') assert.ok(resetModules.has(key.split(':')[0]), key);
  }
});

test('a request whose cwd cannot be entered is refused, not answered from another directory', async () => {
  const { evaluateInContext } = require('../scripts/gate-check-warm');
  const before = process.cwd();
  const call = { tool_name: 'Bash', tool_input: { command: 'ls' } };
  await assert.rejects(evaluateInContext({ input: call, env: { ...process.env }, cwd: path.join(before, 'no-such-dir-xyz') }), /ENOENT/);
  assert.equal(process.cwd(), before);
});
