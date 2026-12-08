'use strict';

// An agent must not be able to unlock ThumbGate's own protection files for itself. The MCP tool
// approve_protected_action and POST /v1/gates/protected-approval are agent-reachable, so they refuse grants that
// reach the self-protect floor. The person's chat approval (scripts/person-approval.js) stays the only way.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-self-approve-'));
process.env.THUMBGATE_STATE_DIR = path.join(tmp, 'state');
const engine = require('../scripts/gates-engine');

const SELF_PROTECTED = [
  'config/gates/default.json', 'config/gates/*.json', '.claude/settings.json', '.claude/settings.local.json',
  '.codex/config.toml', 'scripts/hook-stop.js', 'scripts/hook-*.js', '.thumbgate/prevention-rules.md',
  '.thumbgate/secret-approvals.json', 'governance-state.json', '**', '*', '**/*.json', '.claude/**', 'scripts/**',
];

test('an agent grant is refused for every self-protect target and every glob that reaches one', () => {
  for (const glob of SELF_PROTECTED) {
    assert.throws(
      () => engine.approveProtectedActionFromAgent({ pathGlobs: [glob], reason: 'unlock my own guard' }),
      (err) => err.code === 'SELF_PROTECT_PERSON_ONLY',
      glob,
    );
  }
  assert.deepEqual(engine.loadGovernanceState().protectedApprovals || [], []);
});

test('one self-protect glob in a mixed list refuses the whole grant', () => {
  assert.throws(
    () => engine.approveProtectedActionFromAgent({ pathGlobs: ['docs/readme.md', '.claude/settings.json'], reason: 'mixed list' }),
    /person|approve/,
  );
  assert.deepEqual(engine.loadGovernanceState().protectedApprovals || [], []);
});

test('ordinary protected files stay agent-approvable', () => {
  const entry = engine.approveProtectedActionFromAgent({ pathGlobs: ['docs/readme.md'], reason: 'doc fix' });
  assert.deepEqual(entry.pathGlobs, ['docs/readme.md']);
});

test('the person path (approveProtectedAction, called by the prompt hook) still grants a self-protect file', () => {
  const entry = engine.approveProtectedAction({ pathGlobs: ['scripts/hook-stop.js'], reason: 'person approved' });
  assert.deepEqual(entry.pathGlobs, ['scripts/hook-stop.js']);
});

test('the REST route returns 403 and grants nothing', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'api', 'server.js'), 'utf8');
  const route = src.slice(src.indexOf("pathname === '/v1/gates/protected-approval'"));
  assert.match(route.slice(0, 900), /approveProtectedActionFromAgent/);
  assert.match(route.slice(0, 900), /SELF_PROTECT_PERSON_ONLY[\s\S]{0,80}createHttpError\(403/);
});

test('the MCP tool handler uses the agent-safe grant', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'adapters', 'mcp', 'server-stdio.js'), 'utf8');
  const at = src.indexOf("case 'approve_protected_action':");
  assert.match(src.slice(at, at + 300), /approveProtectedActionFromAgent/);
});
