'use strict';
// Codex review on #5513: a learned gate's id comes from its pattern and project, not the tenant. Tenant A's
// twice-thumbed-down (hardDeny) gate must not turn tenant B's same-id warn-only gate into a block.
delete process.env.THUMBGATE_HARD_BLOCK_GATES;
// hardDeny gates only refuse when the person opts thumbs-down rules back into blocking (4 Dec 2026 default: a note).
process.env.THUMBGATE_THUMBS_DOWN_BLOCKS = '1';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { withDataScope } = require('../scripts/feedback-scope');
const gates = require('../scripts/gates-engine');

const ID = 'auto-shared-command-id';

function tenantDir(t, hardDeny) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-harddeny-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const gate = { id: ID, pattern: 'notify-all-customers', action: 'block', message: 'thumbs-down twice', projectKey: 'p' };
  if (hardDeny) gate.hardDeny = true;
  fs.writeFileSync(path.join(dir, 'auto-promoted-gates.json'), JSON.stringify({ version: 1, gates: [gate] }));
  return dir;
}

test("one tenant's hardDeny gate does not make another tenant's same-id gate block", (t) => {
  const a = { kind: 'tenant', tenantId: 'tenant-a', feedbackDir: tenantDir(t, true) };
  const b = { kind: 'tenant', tenantId: 'tenant-b', feedbackDir: tenantDir(t, false) };
  withDataScope(a, () => gates.loadGatesConfig());
  withDataScope(b, () => gates.loadGatesConfig());
  assert.equal(withDataScope(a, () => gates.isDefaultHardBlock({ gate: ID })), true, 'tenant A earned the block');
  assert.equal(withDataScope(b, () => gates.isDefaultHardBlock({ gate: ID })), false, 'tenant B only warns');
  assert.equal(withDataScope(b, () => gates.gateBlocks(ID, {})), false);
});
