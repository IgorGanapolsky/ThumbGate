'use strict';

// Post-quantum (ML-DSA) receipt signatures, alone and alongside Ed25519 (scripts/action-receipts.js).
// The signing tests need Node 24.6+ with OpenSSL 3.5 and are skipped elsewhere; .github/workflows/pq-receipts.yml
// runs them on Node 24. The rest run on every Node.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'receipt-pq-test-'));
process.env.THUMBGATE_FEEDBACK_DIR = tmpDir;
process.env.THUMBGATE_RECEIPT_ED25519_KEY = path.join(tmpDir, 'no-ed-key.pem');
process.env.THUMBGATE_RECEIPT_ML_DSA_KEY = path.join(tmpDir, 'no-pq-key.pem');
const receipts = require('../scripts/action-receipts');

const supported = receipts.mlDsaSupported();
const needsPq = { skip: !supported && `ML-DSA needs Node 24.6+ (this is ${process.versions.node})` };
const cli = path.join(__dirname, '..', 'bin', 'cli.js');

test.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

function ledger(name, n) {
  const scratch = fs.mkdtempSync(path.join(tmpDir, `${name}-`));
  const prev = process.env.THUMBGATE_FEEDBACK_DIR;
  process.env.THUMBGATE_FEEDBACK_DIR = scratch;
  try {
    const written = [];
    for (let i = 0; i < n; i += 1) written.push(receipts.recordReceipt({ actionId: `${name}${i}`, toolName: 'Bash', toolInput: { command: `echo ${i}` }, decision: 'allow' }));
    return { file: path.join(scratch, 'action-receipts.jsonl'), written };
  } finally { process.env.THUMBGATE_FEEDBACK_DIR = prev; }
}

const lines = (file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
const rewrite = (file, all) => fs.writeFileSync(file, `${all.join('\n')}\n`);

function withKeys(names, fn) {
  const prevEd = process.env.THUMBGATE_RECEIPT_ED25519_KEY;
  const prevPq = process.env.THUMBGATE_RECEIPT_ML_DSA_KEY;
  if (names.ed) process.env.THUMBGATE_RECEIPT_ED25519_KEY = path.join(tmpDir, names.ed);
  if (names.pq) process.env.THUMBGATE_RECEIPT_ML_DSA_KEY = path.join(tmpDir, names.pq);
  try { return fn(); } finally {
    process.env.THUMBGATE_RECEIPT_ED25519_KEY = prevEd;
    process.env.THUMBGATE_RECEIPT_ML_DSA_KEY = prevPq;
  }
}

test('the ML-DSA signature sits outside the entry hash, its key id and parameter set inside it', () => {
  const entry = { seq: 1, prevHash: receipts.CHAIN_GENESIS, actionId: 'x', mlDsaKeyId: 'abc', mlDsaAlg: 'ml-dsa-65' };
  const hash = receipts.receiptEntryHash(entry);
  assert.equal(receipts.receiptEntryHash({ ...entry, mlDsaSignature: 'c2ln' }), hash);
  assert.notEqual(receipts.receiptEntryHash({ ...entry, mlDsaAlg: 'ml-dsa-44' }), hash, 'downgrading the parameter set breaks the hash');
  assert.notEqual(receipts.receiptEntryHash({ ...entry, mlDsaKeyId: 'def' }), hash);
});

test('receipts written without an ML-DSA key have no ML-DSA fields and still verify', () => {
  const { file, written } = ledger('plain', 2);
  assert.equal('mlDsaSignature' in written[0], false);
  const result = receipts.verifyReceiptChain({ file });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.pqSigned, 0);
});

test('a non-ML-DSA key at the ML-DSA path is not used', () => {
  const keyPath = path.join(tmpDir, 'wrong-type.pem');
  fs.writeFileSync(keyPath, crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }));
  assert.equal(receipts.loadMlDsaSigner({ ...process.env, THUMBGATE_RECEIPT_ML_DSA_KEY: keyPath }), null);
});

test('an Ed25519 public key passed as the ML-DSA key is refused', needsPq, () => {
  const { file } = ledger('wrongpub', 1);
  const ed = crypto.generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' });
  assert.deepEqual(receipts.verifyReceiptChain({ file, pqPublicKey: ed }).errors.map((e) => e.reason), ['bad_pq_public_key']);
});

test('on a Node without ML-DSA, keygen --pq and --pq-pubkey say so instead of passing', { skip: supported && 'this Node supports ML-DSA' }, () => {
  const run = spawnSync(process.execPath, [cli, 'receipts', 'keygen', '--pq'], { encoding: 'utf8', env: { ...process.env } });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Node 24\.6/);
  const { file } = ledger('old-node', 1);
  assert.deepEqual(receipts.verifyReceiptChain({ file, pqPublicKey: 'anything' }).errors.map((e) => e.reason), ['ml_dsa_unsupported']);
  assert.throws(() => receipts.generateMlDsaKey({ keyPath: path.join(tmpDir, 'never.pem') }), /Node 24\.6/);
  assert.equal(fs.existsSync(path.join(tmpDir, 'never.pem')), false);
});

test('an unknown ML-DSA parameter set is refused', () => {
  assert.throws(() => receipts.generateMlDsaKey({ alg: 'ml-dsa-1', keyPath: path.join(tmpDir, 'bad-alg.pem') }), /Unknown ML-DSA parameter set/);
});

test('hybrid: receipts carry Ed25519 and ML-DSA signatures and each is checked on its own', needsPq, () => {
  withKeys({ ed: 'hybrid-ed.pem', pq: 'hybrid-pq.pem' }, () => {
    const ed = receipts.generateEd25519Key();
    const pq = receipts.generateMlDsaKey();
    assert.equal(pq.alg, 'ml-dsa-65');
    assert.equal(fs.statSync(pq.keyPath).mode & 0o077, 0, 'private key is owner-only');
    const { file, written } = ledger('hybrid', 3);
    assert.equal(written[0].mlDsaKeyId, pq.keyId);
    assert.equal(written[0].mlDsaAlg, 'ml-dsa-65');
    assert.ok(written[0].ed25519Signature && written[0].mlDsaSignature);

    const both = receipts.verifyReceiptChain({ file, publicKey: ed.publicKeyPem, pqPublicKey: pq.publicKeyPem, requireSigned: true });
    assert.equal(both.ok, true, JSON.stringify(both.errors));
    assert.equal(both.pqSigned, 3);
    assert.equal(both.pqAlg, 'ml-dsa-65');

    // A forger edits the newest entry and re-hashes it (so the chain still links): both signatures fail.
    const all = lines(file);
    const forged = JSON.parse(all[2]);
    forged.decision = 'deny';
    forged.entryHash = receipts.receiptEntryHash(forged);
    all[2] = JSON.stringify(forged);
    rewrite(file, all);
    assert.deepEqual(receipts.verifyReceiptChain({ file, publicKey: ed.publicKeyPem, pqPublicKey: pq.publicKeyPem }).errors.map((e) => e.reason).sort(), ['bad_signature', 'pq_bad_signature']);
  });
});

test('stripping the ML-DSA signature fails strict mode; another ML-DSA key is reported as such', needsPq, () => {
  withKeys({ pq: 'strip-pq.pem' }, () => {
    const pq = receipts.generateMlDsaKey({ alg: 'ml-dsa-87' });
    const { file } = ledger('strip', 2);
    const ok = receipts.verifyReceiptChain({ file, pqPublicKey: pq.publicKeyPem, requireSigned: true });
    assert.equal(ok.ok, true, JSON.stringify(ok.errors));

    const other = crypto.generateKeyPairSync('ml-dsa-87').publicKey.export({ type: 'spki', format: 'pem' });
    assert.ok(receipts.verifyReceiptChain({ file, pqPublicKey: other }).errors.every((e) => e.reason === 'pq_signed_by_other_key'));

    const all = lines(file);
    const stripped = JSON.parse(all[0]);
    delete stripped.mlDsaSignature;
    all[0] = JSON.stringify(stripped);
    rewrite(file, all);
    assert.equal(receipts.verifyReceiptChain({ file, pqPublicKey: pq.publicKeyPem }).ok, true, 'lenient mode only counts');
    assert.deepEqual(receipts.verifyReceiptChain({ file, pqPublicKey: pq.publicKeyPem, requireSigned: true }).errors.map((e) => [e.line, e.reason]), [[1, 'pq_unsigned']]);
  });
});

test('CLI: keygen --pq, pubkey --pq and verify --pq-pubkey', needsPq, () => {
  const keyPath = path.join(tmpDir, 'cli-pq.pem');
  const env = { ...process.env, THUMBGATE_RECEIPT_ML_DSA_KEY: keyPath };
  const made = spawnSync(process.execPath, [cli, 'receipts', 'keygen', '--pq', 'ml-dsa-44', '--json'], { encoding: 'utf8', env });
  assert.equal(made.status, 0, made.stderr);
  const info = JSON.parse(made.stdout);
  assert.equal(info.alg, 'ml-dsa-44');
  const shown = spawnSync(process.execPath, [cli, 'receipts', 'pubkey', '--pq'], { encoding: 'utf8', env });
  assert.equal(shown.stdout, info.publicKeyPem);
  const pub = path.join(tmpDir, 'cli-pq-public.pem');
  fs.writeFileSync(pub, info.publicKeyPem);

  const { file } = withKeys({ pq: 'cli-pq.pem' }, () => ledger('cli', 2));
  const good = spawnSync(process.execPath, [cli, 'receipts', 'verify', '--file', file, '--pq-pubkey', pub, '--require-signed'], { encoding: 'utf8', env });
  assert.equal(good.status, 0, good.stdout + good.stderr);
  assert.match(good.stdout, /Post-quantum ml-dsa-44 signatures checked/);
});
