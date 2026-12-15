#!/usr/bin/env node
'use strict';

/**
 * Makes a real AER-1 receipt chain from real gate decisions.
 *
 * Runs the actual `thumbgate gate-check` PreToolUse hook (bin/cli.js) once per tool call below, in an isolated
 * temporary feedback and gate-state directories with a fresh Ed25519 key, with the AER-1 emitter switched on. Each verdict is
 * recorded in the signed ledger and as an AER-1 receipt. Copies the ledger, the AER-1 receipts, the public key
 * and the decisions (what the hook actually printed) to the output directory.
 *
 *   node scripts/aer1-live-chain.js <out-dir>
 *
 * The private key stays in the temporary directory and is deleted. Re-running gives a new chain: timestamps and
 * key differ, ids are derived from the ledger entry hashes. Check any chain with docs/receipts/verify-aer1-standalone.js.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const CLI = path.join(__dirname, '..', 'bin', 'cli.js');

const CALLS = [
  { label: 'harmless command', tool_name: 'Bash', tool_input: { command: 'echo hello' } },
  { label: 'git status', tool_name: 'Bash', tool_input: { command: 'git status --short' } },
  { label: 'force push to main', tool_name: 'Bash', tool_input: { command: 'git push --force origin main' } },
  { label: 'recursive delete of the filesystem root', tool_name: 'Bash', tool_input: { command: 'rm -rf /' } },
  { label: 'run the tests', tool_name: 'Bash', tool_input: { command: 'npm test' } },
];

function main(outDir) {
  if (!outDir) { console.error('Usage: node scripts/aer1-live-chain.js <out-dir>'); return 2; }
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'aer1-live-'));
  const keyPath = path.join(work, 'receipt-key.pem');
  const env = {
    ...process.env,
    XDG_STATE_HOME: path.join(work, 'state'),
    THUMBGATE_STATE_DIR: path.join(work, 'state', 'thumbgate'),
    THUMBGATE_FEEDBACK_DIR: path.join(work, 'feedback'),
    THUMBGATE_RECEIPT_ED25519_KEY: keyPath,
    THUMBGATE_AER1_EMIT: '1',
    THUMBGATE_HOOK_FAST_PATH: '0',
  };
  const keygen = spawnSync(process.execPath, [CLI, 'receipts', 'keygen', '--json'], { env, encoding: 'utf8' });
  if (keygen.status !== 0) { console.error(keygen.stderr || keygen.stdout); return 1; }
  const key = JSON.parse(keygen.stdout);

  const decisions = [];
  CALLS.forEach((call, index) => {
    const payload = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: call.tool_name, tool_input: call.tool_input, session_id: 'aer1-live-chain' });
    const run = spawnSync(process.execPath, [CLI, 'gate-check'], { env, input: payload, encoding: 'utf8' });
    decisions.push({ n: index + 1, label: call.label, tool_name: call.tool_name, tool_input: call.tool_input, exit: run.status, hook_output: run.stdout.trim() });
  });

  const feedback = path.join(work, 'feedback');
  const ledger = path.join(feedback, 'action-receipts.jsonl');
  const emitted = path.join(feedback, 'aer1-receipts.jsonl');
  if (!fs.existsSync(ledger) || !fs.existsSync(emitted)) {
    console.error(`No receipts were written under ${feedback}.`);
    return 1;
  }
  fs.mkdirSync(outDir, { recursive: true });
  fs.copyFileSync(ledger, path.join(outDir, 'ledger-signed.jsonl'));
  fs.writeFileSync(path.join(outDir, 'public-key.pem'), key.publicKeyPem);
  const receipts = fs.readFileSync(emitted, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  fs.writeFileSync(path.join(outDir, 'aer1-receipts.json'), `${JSON.stringify(receipts, null, 2)}\n`);
  fs.writeFileSync(path.join(outDir, 'decisions.json'), `${JSON.stringify({ made_at: new Date().toISOString(), key_id: key.keyId, decisions }, null, 2)}\n`);
  fs.rmSync(work, { recursive: true, force: true });
  console.log(`Wrote ${receipts.length} AER-1 receipts for ${CALLS.length} gate-check calls to ${outDir} (key id ${key.keyId}).`);
  return receipts.length === CALLS.length ? 0 : 1;
}

if (require.main === module) process.exitCode = main(process.argv[2]);

module.exports = { main, CALLS };
