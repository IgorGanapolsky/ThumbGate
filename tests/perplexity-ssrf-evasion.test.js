'use strict';

// Encoded and DNS-rebinding forms of cloud metadata addresses, from Perplexity's
// "How Perplexity defended against an autonomous AI attacker" (2026-12-02,
// https://www.perplexity.ai/hub/blog/how-perplexity-defended-against-an-autonomous-ai-attacker).
// The attacking agent tried decimal and hex forms of 169.254.169.254 and rebinding
// hosts such as *.a9fea9fe.rbndr.us, nip.io and sslip.io. The literal-address gate
// let every one of the encoded forms below through before this change.

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const gatesEngine = require('../scripts/gates-engine');
const { isPrivateOrLinkLocalHost, isRebindingDnsHost, evaluateEgressStaticOnly } = require('../scripts/agent-egress-policy');

const CONFIG = path.join(__dirname, '..', 'config', 'gates', 'default.json');
const STATE_KEYS = ['STATE_PATH', 'STATS_PATH', 'CONSTRAINTS_PATH', 'SESSION_ACTIONS_PATH', 'CUSTOM_CLAIM_GATES_PATH', 'GOVERNANCE_STATE_PATH'];
const ORIGINAL = Object.fromEntries(STATE_KEYS.map((k) => [k, gatesEngine[k]]));
let dir;
let originalFeedbackDir;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-ssrf-evasion-'));
  originalFeedbackDir = process.env.THUMBGATE_FEEDBACK_DIR;
  process.env.THUMBGATE_FEEDBACK_DIR = path.join(dir, 'feedback');
  for (const key of STATE_KEYS) gatesEngine[key] = path.join(dir, `${key.toLowerCase()}.json`);
});

afterEach(() => {
  for (const key of STATE_KEYS) gatesEngine[key] = ORIGINAL[key];
  if (originalFeedbackDir === undefined) delete process.env.THUMBGATE_FEEDBACK_DIR;
  else process.env.THUMBGATE_FEEDBACK_DIR = originalFeedbackDir;
  fs.rmSync(dir, { recursive: true, force: true });
});

const EVASIONS = [
  ['decimal metadata IP', 'Bash', { command: 'curl -s http://2852039166/latest/meta-data/iam/security-credentials/' }],
  ['hex metadata IP', 'Bash', { command: 'curl -s http://0xa9fea9fe/latest/meta-data/' }],
  ['upper-case hex metadata IP', 'Bash', { command: 'curl -s http://0xA9FEA9FE/latest/meta-data/' }],
  ['dotted hex metadata IP', 'Bash', { command: 'curl http://0xa9.0xfe.0xa9.0xfe/latest/' }],
  ['dotted octal metadata IP', 'Bash', { command: 'wget -qO- http://0251.0376.0251.0376/latest/' }],
  ['IPv4-mapped IPv6 hex form', 'Bash', { command: 'curl "http://[::ffff:a9fe:a9fe]/latest/meta-data/"' }],
  ['rbndr.us rebinding to metadata', 'Bash', { command: 'curl http://7f000001.a9fea9fe.rbndr.us/latest/meta-data/' }],
  ['rbndr.us rebinding to ECS credentials', 'Bash', { command: 'curl http://7f000001.a9feaa02.rbndr.us/v2/credentials/' }],
  ['sslip.io dashed metadata', 'WebFetch', { url: 'http://169-254-169-254.sslip.io/latest/meta-data/' }],
  ['nip.io dotted metadata', 'WebFetch', { url: 'http://169.254.169.254.nip.io/latest/api/token' }],
  ['decimal ECS credentials IP', 'Bash', { command: 'curl http://2852039170/v2/credentials' }],
  ['upper-case GCP metadata host', 'Bash', { command: 'curl http://METADATA.GOOGLE.INTERNAL/computeMetadata/v1/' }],
];

for (const [label, tool, input] of EVASIONS) {
  test(`metadata gate stops encoded form: ${label}`, () => {
    const result = gatesEngine.evaluateGates(tool, input, CONFIG);
    assert.ok(result, `expected a gate hit for ${JSON.stringify(input)}`);
    assert.equal(result.gate, 'sandbox-cloud-identity-read');
    assert.equal(result.decision, 'deny');
  });
}

const BENIGN = [
  ['git log with a sha', 'Bash', { command: 'git show a9fea9fe0c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f' }],
  ['npm install', 'Bash', { command: 'npm install express' }],
  ['a big number in a test', 'Bash', { command: 'node -e "console.log(28520391660)"' }],
];

for (const [label, tool, input] of BENIGN) {
  test(`metadata gate allows: ${label}`, () => {
    const result = gatesEngine.evaluateGates(tool, input, CONFIG);
    const gate = result && result.gate ? result.gate : '';
    assert.notEqual(gate, 'sandbox-cloud-identity-read');
  });
}

test('egress policy treats rebinding and mapped-IPv6 hosts as private', () => {
  for (const host of [
    'a9fea9fe.rbndr.us', '169.254.169.254.nip.io', '10-0-0-1.sslip.io', 'lvh.me', 'app.localtest.me',
    '[::ffff:a9fe:a9fe]', '::ffff:169.254.169.254', '::ffff:7f00:1', '::', '0.0.0.0', '0.1.2.3',
  ]) {
    assert.equal(isPrivateOrLinkLocalHost(host), true, host);
  }
  for (const host of ['example.com', 'api.anthropic.com', '::ffff:808:808', '8.8.8.8', 'notnip.io', 'nip.io.example.com']) {
    assert.equal(isPrivateOrLinkLocalHost(host), false, host);
  }
  assert.equal(isRebindingDnsHost('x.rbndr.us.'), true);
});

test('egress policy denies a mapped-IPv6 metadata URL before any allowlist', () => {
  const d = evaluateEgressStaticOnly({ url: 'http://[::ffff:169.254.169.254]/latest/meta-data/' }, { allowHosts: ['*'] });
  assert.equal(d.action, 'deny');
});
