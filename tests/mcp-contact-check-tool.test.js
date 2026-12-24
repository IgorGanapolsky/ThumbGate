'use strict';

// `contact_check` is the contact guard's read-only pre-check for an assistant with no hook in front of it
// (Claude Desktop, other chat apps). It cannot stop a send; it tells the assistant what ThumbGate has on record.
// The test points THUMBGATE_MCP_POLICY_PATH at a temporary copy of the allowlist that includes the tool, so it
// checks the tool itself whichever profiles the shipped allowlist lists it in.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-contact-check-'));
const contactsDir = path.join(tmp, 'contacts');
const policyPath = path.join(tmp, 'policy.json');
const SAVED = {};
const ENV = {
  THUMBGATE_FEEDBACK_DIR: path.join(tmp, 'feedback'),
  THUMBGATE_CONTACTS_DIR: contactsDir,
  THUMBGATE_MCP_PROFILE: 'default',
  THUMBGATE_MCP_POLICY_PATH: policyPath,
  THUMBGATE_OUTREACH_SEED: path.join(tmp, 'no-seed.json'),
  THUMBGATE_DNC_HASHES: path.join(tmp, 'no-hashes.json'),
};

function writePolicy() {
  const policy = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'mcp-allowlists.json'), 'utf8'));
  const entry = policy.profiles.default;
  const tools = Array.isArray(entry) ? entry : (entry.tools || entry.allow);
  if (!tools.includes('contact_check')) tools.push('contact_check');
  fs.writeFileSync(policyPath, JSON.stringify(policy));
}

let server;
before(() => {
  for (const [k, v] of Object.entries(ENV)) { SAVED[k] = process.env[k]; process.env[k] = v; }
  delete process.env.THUMBGATE_CONTACT_GUARD;
  fs.writeFileSync(path.join(tmp, 'no-hashes.json'), '{}');
  fs.writeFileSync(path.join(tmp, 'no-seed.json'), '{}');
  writePolicy();
  server = require('../adapters/mcp/server-stdio');
});
after(() => {
  for (const [k, v] of Object.entries(SAVED)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(tmp, { recursive: true, force: true });
});

const result = (r) => JSON.parse(r.content[0].text);

test('contact_check is a read-only tool that says it is advice only', () => {
  const tool = server.TOOLS.find((t) => t.name === 'contact_check');
  assert.ok(tool, 'contact_check is registered');
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.deepEqual(tool.inputSchema.required, ['to']);
  assert.match(tool.description, /cannot block the send itself/);
});

test('an unknown person gets advice that history was not read, never a silent "clear"', async () => {
  const out = result(await server.callTool('contact_check', { to: 'new.person@example.org', subject: 'Hello', body: 'Hi there' }));
  assert.equal(out.decision, 'advice');
  assert.match(out.gate, /^contact-guard:/);
  assert.match(out.enforcement, /cannot block a send/);
});

test('a person marked do-not-contact is a stop', async () => {
  const guard = require('../scripts/contact-guard');
  guard.setDoNotContact({ feedbackDir: contactsDir, to: 'asked.not.to@example.org', domain: '', reason: 'asked' });
  const out = result(await server.callTool('contact_check', { to: 'friend@example.org, asked.not.to@example.org', body: 'Checking in' }));
  assert.equal(out.decision, 'stop');
});

test('with the guard off the tool says nothing was checked', async () => {
  process.env.THUMBGATE_CONTACT_GUARD = 'off';
  try {
    const out = result(await server.callTool('contact_check', { to: 'x@example.org' }));
    assert.equal(out.decision, 'no_findings');
    assert.match(out.message, /switched off/);
  } finally { delete process.env.THUMBGATE_CONTACT_GUARD; }
});

test('a call without a recipient is refused', async () => {
  await assert.rejects(() => server.callTool('contact_check', { subject: 'no recipient' }), /Missing required parameter: .to./);
});

test('the check only reads: asking twice leaves no record that a send happened', async () => {
  const guard = require('../scripts/contact-guard');
  await server.callTool('contact_check', { to: 'reader@example.org', body: 'one' });
  await server.callTool('contact_check', { to: 'reader@example.org', body: 'two' });
  const state = guard.readState(contactsDir);
  const c = state.contacts['reader@example.org'];
  assert.ok(!c || !c.lastSent, 'no send was recorded');
});
