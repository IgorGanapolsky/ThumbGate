// Regression tests for the receipt-audit patch (policy stamp scope, key-change
// warning, settings history, previous-seal-linked seals, checkpoint verification).
// Run from the package root: node --test tests/receipt-audit-fixes.test.js
// Self-contained: temp HOME, throwaway keys, synthetic receipts only.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const PKG = process.env.THUMBGATE_PKG_DIR || path.join(__dirname, '..');
const ar = require(path.join(PKG, 'scripts', 'action-receipts.js'));

const canon = (v) => {
  if (v === null || typeof v !== 'object') return JSON.stringify(v === undefined ? null : v);
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`;
};
const sha256Hex = (t) => crypto.createHash('sha256').update(t).digest('hex');

function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-audit-test-'));
  const home = path.join(root, 'home');
  const work = path.join(root, 'work');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(work, { recursive: true });
  process.env.HOME = home;
  process.env.PWD = work; // the module prefers PWD over process.cwd() when resolving the project
  process.chdir(work);
  delete process.env.INIT_CWD; // npm sets it, and the project resolver would prefer it over PWD
  delete process.env.THUMBGATE_STRICT_ENFORCEMENT;
  delete process.env.THUMBGATE_GOVERNANCE_MODE;
  delete process.env.THUMBGATE_RECEIPT_SEALED_AT;
  delete process.env.THUMBGATE_EXTRA_GATES;
  // Resolve ledger/seals lazily: the module prefers an existing global store, so the
  // active directory depends on what setup has already created.
  const ledger = () => ar.getReceiptsPath();
  const seals = () => path.join(path.dirname(ar.getReceiptsPath()), 'action-receipt-seals.jsonl');
  return { root, home, work, ledger, seals };
}

function recordN(n) {
  const out = [];
  for (let i = 0; i < n; i++) {
    out.push(ar.recordReceipt({ toolName: 'Bash', toolInput: `cmd ${Date.now()}-${i}`, target: '/repo', decision: 'allow', idempotencyKey: `t-${Date.now()}-${i}` }));
  }
  return out;
}

function rewriteWithStolenKey(ledger, keyPath, mutate) {
  const priv = crypto.createPrivateKey(fs.readFileSync(keyPath, 'utf8'));
  const lines = fs.readFileSync(ledger, 'utf8').trim().split('\n');
  let prev = 'GENESIS';
  const out = lines.map((l, i) => {
    const e = JSON.parse(l);
    if (mutate) mutate(e, i);
    delete e.entryHash; delete e.ed25519Signature;
    e.seq = i + 1; e.prevHash = prev;
    const h = sha256Hex(canon(e));
    e.entryHash = h;
    e.ed25519Signature = crypto.sign(null, Buffer.from(h, 'utf8'), priv).toString('base64');
    prev = h;
    return JSON.stringify(e);
  });
  return out.join('\n') + '\n';
}

test('policy stamp: enforcement mode changes the fingerprint', () => {
  makeSandbox();
  const a = recordN(1)[0];
  assert.equal(a.policy.enforcementMode, 'sidecar');
  process.env.THUMBGATE_STRICT_ENFORCEMENT = '1';
  const b = recordN(1)[0];
  assert.equal(b.policy.enforcementMode, 'live');
  assert.notEqual(a.policy.policyHash, b.policy.policyHash, 'strict on/off must produce different policyHash');
  process.env.THUMBGATE_STRICT_ENFORCEMENT = '0';
  process.env.THUMBGATE_GOVERNANCE_MODE = 'live';
  const c = recordN(1)[0];
  assert.equal(c.policy.enforcementMode, 'live');
});

test('settings history: values snapshot, diff, actor/surface, file permissions', () => {
  const sb = makeSandbox();
  recordN(1);
  process.env.THUMBGATE_STRICT_ENFORCEMENT = '1';
  const changed = recordN(1)[0];
  assert.ok(changed.policyChange, 'drift receipt carries policyChange');
  assert.equal(changed.policyChange.actor, 'unknown');
  assert.equal(changed.policyChange.surface, 'unknown');
  const changeLog = path.join(path.dirname(sb.ledger()), 'policy-changes.jsonl');
  const entry = JSON.parse(fs.readFileSync(changeLog, 'utf8').trim().split('\n').pop());
  assert.equal(entry.from, changed.policyChange.from);
  assert.equal(entry.to, changed.policyChange.to);
  assert.ok(Array.isArray(entry.addedGateIds) && Array.isArray(entry.removedGateIds));
  assert.equal((fs.statSync(changeLog).mode & 0o777), 0o600, 'change log must be 0600');
  const snapDir = path.join(path.dirname(sb.ledger()), 'policies');
  const snaps = fs.readdirSync(snapDir);
  assert.equal(snaps.length, 2, 'one snapshot per fingerprint');
  const snap = JSON.parse(fs.readFileSync(path.join(snapDir, snaps[0]), 'utf8'));
  assert.ok(Array.isArray(snap.gates) && snap.gates.length > 0, 'snapshot preserves actual settings values');
  assert.equal((fs.statSync(path.join(snapDir, snaps[0])).mode & 0o777), 0o600, 'snapshots must be 0600');
  assert.ok(!JSON.stringify(snap).includes(process.env.THUMBGATE_API_KEY || '\0secret'), 'no secret material in snapshot');
});

test('settings diff: value change within an existing gate id records old and new values', () => {
  const sb = makeSandbox();
  const extra = path.join(sb.work, 'extra-gates.json');
  fs.writeFileSync(extra, JSON.stringify({ gates: [{ id: 'custom-gate', pattern: 'alpha', action: 'warn' }] }));
  process.env.THUMBGATE_EXTRA_GATES = extra;
  recordN(1);
  fs.writeFileSync(extra, JSON.stringify({ gates: [{ id: 'custom-gate', pattern: 'beta', action: 'warn' }] }));
  const changed = recordN(1)[0];
  assert.ok(changed.policyChange, 'drift recorded');
  const entry = JSON.parse(fs.readFileSync(path.join(path.dirname(sb.ledger()), 'policy-changes.jsonl'), 'utf8').trim().split('\n').pop());
  const diff = (entry.changedGates || []).find((g) => g.id === 'custom-gate');
  assert.ok(diff, 'changed gate id present in the log');
  assert.equal(diff.from.pattern, 'alpha');
  assert.equal(diff.to.pattern, 'beta');
});

test('key change: first seen changed key is recorded on the receipt', () => {
  const sb = makeSandbox();
  ar.generateEd25519Key();
  recordN(1);
  fs.rmSync(path.join(sb.home, '.thumbgate', 'receipt-signing-ed25519.pem'));
  ar.generateEd25519Key();
  const r = recordN(1)[0];
  assert.ok(r.signingKeyChanged && r.signingKeyChanged.from && r.signingKeyChanged.to, 'rotation recorded');
  assert.notEqual(r.signingKeyChanged.from, r.signingKeyChanged.to);
});

test('seals: day boundary chaining, extension allowed, truncation and rewrite caught', () => {
  const sb = makeSandbox();
  ar.generateEd25519Key();
  const pub = fs.readFileSync(path.join(sb.home, '.thumbgate', 'receipt-signing-ed25519.pem'), 'utf8');
  recordN(3);
  const day1 = ar.createReceiptSeal({ sealedAt: '2026-11-28T23:59:00Z' });
  assert.ok(day1.ok && day1.signed);
  recordN(2);
  const day2 = ar.createReceiptSeal({ sealedAt: '2026-11-29T00:01:00Z' });
  assert.equal(day2.seal.prevSealHash, day1.seal.sealHash, 'day-2 seal links to day-1 seal');
  let res = ar.verifyReceiptChain({ publicKey: pub, pinnedSeal: day1.seal, requireSigned: true });
  assert.ok(res.ok, `legitimate extension must verify: ${JSON.stringify(res.errors)}`);
  // tail truncation below the sealed point
  const lines = fs.readFileSync(sb.ledger(), 'utf8').trim().split('\n');
  const trunc = path.join(sb.work, 'trunc.jsonl');
  fs.writeFileSync(trunc, lines.slice(0, 2).join('\n') + '\n');
  res = ar.verifyReceiptChain({ file: trunc, publicKey: pub, pinnedSeal: day1.seal, requireSigned: true });
  assert.ok(!res.ok && res.errors.some((e) => e.reason === 'pinned_head_not_in_chain'), 'truncation caught');
  // full rewrite with stolen key: passes without a seal, fails with one
  const forged = path.join(sb.work, 'forged.jsonl');
  fs.writeFileSync(forged, rewriteWithStolenKey(sb.ledger(), path.join(sb.home, '.thumbgate', 'receipt-signing-ed25519.pem'), (e, i) => { if (i === 0) e.decision = 'deny'; }));
  res = ar.verifyReceiptChain({ file: forged, publicKey: pub, requireSigned: true });
  assert.ok(res.ok, 'rewrite-and-resign still passes without a checkpoint (documented residual risk)');
  res = ar.verifyReceiptChain({ file: forged, publicKey: pub, pinnedSeal: day1.seal, requireSigned: true });
  assert.ok(!res.ok && res.errors.some((e) => e.reason === 'pinned_head_not_in_chain'), 'pinned seal catches the rewrite');
});

test('seals: unsigned fallback written, reported, never validates', () => {
  const sb = makeSandbox();
  recordN(1); // no key generated
  const res = ar.createReceiptSeal();
  assert.ok(res.ok && !res.signed && res.seal.unsigned === true && res.seal.signature === null, 'unsigned seal written');
  const lines = fs.readFileSync(sb.seals(), 'utf8').trim().split('\n');
  assert.equal(JSON.parse(lines[lines.length - 1]).unsigned, true, 'unsigned seal persisted');
  ar.generateEd25519Key();
  const pub = fs.readFileSync(path.join(sb.home, '.thumbgate', 'receipt-signing-ed25519.pem'), 'utf8');
  const v = ar.verifyReceiptChain({ publicKey: pub, pinnedSeal: res.seal });
  assert.ok(!v.ok && v.errors.some((e) => e.reason === 'unsigned_seal'), 'unsigned seal never validates');
});

test('seals: malformed, altered, empty-ledger and missing-pubkey handling', () => {
  const sb = makeSandbox();
  ar.generateEd25519Key();
  const pub = fs.readFileSync(path.join(sb.home, '.thumbgate', 'receipt-signing-ed25519.pem'), 'utf8');
  recordN(1);
  const seal = ar.createReceiptSeal().seal;
  // altered sealedAt invalidates the seal hash
  const altered = { ...seal, sealedAt: '2020-01-01T00:00:00Z' };
  let v = ar.verifyReceiptChain({ publicKey: pub, pinnedSeal: altered, requireSigned: true });
  assert.ok(!v.ok && v.errors.some((e) => e.reason === 'bad_seal'), 'altered date rejected');
  // schema violation
  v = ar.verifyReceiptChain({ publicKey: pub, pinnedSeal: { head: 'x' }, requireSigned: true });
  assert.ok(!v.ok && v.errors.some((e) => e.reason === 'bad_seal'), 'malformed seal rejected');
  // missing pubkey fails closed
  v = ar.verifyReceiptChain({ pinnedSeal: seal, requireSigned: true });
  assert.ok(!v.ok && v.errors.some((e) => e.reason === 'pinned_seal_needs_pubkey' || e.reason === 'public_key_required'), 'no pubkey, no pass');
  // seal over an empty ledger verifies while the ledger stays empty
  const sb2 = makeSandbox();
  ar.generateEd25519Key();
  const pub2 = fs.readFileSync(path.join(sb2.home, '.thumbgate', 'receipt-signing-ed25519.pem'), 'utf8');
  const emptySeal = ar.createReceiptSeal().seal;
  assert.equal(emptySeal.seq, 0);
  fs.mkdirSync(path.dirname(sb2.ledger()), { recursive: true });
  fs.writeFileSync(sb2.ledger(), '');
  v = ar.verifyReceiptChain({ publicKey: pub2, pinnedSeal: emptySeal });
  assert.ok(v.ok, `empty-ledger seal must verify while empty: ${JSON.stringify(v.errors)}`);
});

test('seal-verify: corrupt prior seal, dropped seal, foreign key', () => {
  const sb = makeSandbox();
  ar.generateEd25519Key();
  const pub = fs.readFileSync(path.join(sb.home, '.thumbgate', 'receipt-signing-ed25519.pem'), 'utf8');
  recordN(1);
  ar.createReceiptSeal({ sealedAt: '2026-11-28T23:59:00Z' });
  recordN(1);
  ar.createReceiptSeal({ sealedAt: '2026-11-29T00:01:00Z' });
  recordN(1);
  ar.createReceiptSeal({ sealedAt: '2026-11-30T00:01:00Z' });
  let res = ar.verifySealsFile({ file: sb.seals(), publicKey: pub });
  assert.ok(res.ok && res.total === 3, `clean seals file verifies: ${JSON.stringify(res.errors)}`);
  // corrupt the first seal after later seals exist
  const lines = fs.readFileSync(sb.seals(), 'utf8').trim().split('\n');
  const first = JSON.parse(lines[0]);
  first.seq = 999; // edited after the fact
  lines[0] = JSON.stringify(first);
  const corruptPath = path.join(sb.work, 'seals-corrupt.jsonl');
  fs.writeFileSync(corruptPath, lines.join('\n') + '\n');
  res = ar.verifySealsFile({ file: corruptPath, publicKey: pub });
  assert.ok(!res.ok && res.errors.some((e) => e.seal === 1 && e.reason === 'seal_edited'), 'edited earlier seal caught');
  assert.ok(res.errors.some((e) => e.seal === 2 && e.reason === 'seal_chain_broken'), 'later seal linkage catches it too');
  // dropped middle seal
  const droppedPath = path.join(sb.work, 'seals-dropped.jsonl');
  const orig = fs.readFileSync(sb.seals(), 'utf8').trim().split('\n');
  fs.writeFileSync(droppedPath, [orig[0], orig[2]].join('\n') + '\n');
  res = ar.verifySealsFile({ file: droppedPath, publicKey: pub });
  assert.ok(!res.ok && res.errors.some((e) => e.reason === 'seal_chain_broken'), 'dropped seal caught');
  // foreign key (capture the seals path first: paths resolve against the active environment)
  const sealsFile = sb.seals();
  const sb3 = makeSandbox();
  ar.generateEd25519Key();
  const pub3 = fs.readFileSync(path.join(sb3.home, '.thumbgate', 'receipt-signing-ed25519.pem'), 'utf8');
  res = ar.verifySealsFile({ file: sealsFile, publicKey: pub3 });
  assert.ok(!res.ok && res.errors.some((e) => e.reason === 'signed_by_other_key'), 'foreign key caught');
});

test('full key+ledger+seals replacement is caught only by independently held material', () => {
  const sb = makeSandbox();
  ar.generateEd25519Key();
  const oldPub = fs.readFileSync(path.join(sb.home, '.thumbgate', 'receipt-signing-ed25519.pem'), 'utf8'); // PEM string, as the CLI passes it
  recordN(3);
  const seal = ar.createReceiptSeal().seal; // operator stores this off-machine
  // attacker replaces everything on the machine
  fs.rmSync(path.join(sb.home, '.thumbgate', 'receipt-signing-ed25519.pem'));
  fs.rmSync(sb.ledger());
  fs.rmSync(sb.seals());
  ar.generateEd25519Key(); // attacker's new key
  recordN(3);
  ar.createReceiptSeal();
  const v = ar.verifyReceiptChain({ publicKey: oldPub, requireSigned: true });
  assert.ok(!v.ok && v.errors.some((e) => e.reason === 'signed_by_other_key'), 'trusted old key catches full replacement');
  const v2 = ar.verifyReceiptChain({ publicKey: oldPub, pinnedSeal: seal, requireSigned: true });
  assert.ok(!v2.ok, 'independently stored seal catches full replacement');
});

test('regression: edit, delete, reorder, stripped signature still detected', () => {
  const sb = makeSandbox();
  ar.generateEd25519Key();
  const pub = fs.readFileSync(path.join(sb.home, '.thumbgate', 'receipt-signing-ed25519.pem'), 'utf8');
  recordN(3);
  const lines = fs.readFileSync(sb.ledger(), 'utf8').trim().split('\n');
  const edited = lines.slice(); edited[1] = edited[1].replace('"decision":"allow"', '"decision":"deny"');
  let v = ar.verifyReceiptChain({ file: writeTmp(sb, edited), publicKey: pub, requireSigned: true });
  assert.ok(!v.ok && v.errors.some((e) => e.reason === 'entry_edited'));
  v = ar.verifyReceiptChain({ file: writeTmp(sb, [lines[0], lines[2]]), publicKey: pub, requireSigned: true });
  assert.ok(!v.ok && v.errors.some((e) => e.reason === 'chain_broken'));
  v = ar.verifyReceiptChain({ file: writeTmp(sb, [lines[0], lines[2], lines[1]]), publicKey: pub, requireSigned: true });
  assert.ok(!v.ok && v.errors.some((e) => e.reason === 'chain_broken'));
  const stripped = lines.slice();
  const e1 = JSON.parse(stripped[1]); delete e1.ed25519Signature; delete e1.ed25519KeyId; stripped[1] = JSON.stringify(e1);
  v = ar.verifyReceiptChain({ file: writeTmp(sb, stripped), publicKey: pub, requireSigned: true });
  assert.ok(!v.ok && v.errors.some((e) => e.reason === 'unsigned'));
});

function writeTmp(sb, lines) {
  const p = path.join(sb.work, `tmp-${Math.random().toString(36).slice(2)}.jsonl`);
  fs.writeFileSync(p, lines.join('\n') + '\n');
  return p;
}

test('pinned checkpoint: a deleted default ledger cannot pass against a nonempty pinned seal', () => {
  const sb = makeSandbox();
  ar.generateEd25519Key();
  const pub = fs.readFileSync(path.join(sb.home, '.thumbgate', 'receipt-signing-ed25519.pem'), 'utf8');
  recordN(3);
  const sealed = ar.createReceiptSeal({ sealedAt: '2026-11-28T23:59:00Z' });
  assert.ok(sealed.ok && sealed.signed);
  fs.unlinkSync(sb.ledger());
  const res = ar.verifyReceiptChain({ publicKey: pub, pinnedSeal: sealed.seal, requireSigned: true });
  assert.ok(!res.ok, 'a missing ledger must not satisfy a nonempty pinned checkpoint');
  assert.ok(res.errors.some((e) => e.reason === 'pinned_head_not_in_chain'), JSON.stringify(res.errors));
  // With no pinned seal and no ledger yet, the default stays an empty, valid ledger.
  const plain = ar.verifyReceiptChain({});
  assert.ok(plain.ok && plain.total === 0, 'no ledger and no pin is still an empty valid ledger');
});

test('pinned checkpoint: dropping only the final sealed entry (tail truncation at the boundary) is caught', () => {
  const sb = makeSandbox();
  ar.generateEd25519Key();
  const pub = fs.readFileSync(path.join(sb.home, '.thumbgate', 'receipt-signing-ed25519.pem'), 'utf8');
  recordN(6);
  const sealed = ar.createReceiptSeal({ sealedAt: '2026-11-29T00:01:00Z' });
  assert.ok(sealed.ok && sealed.signed && sealed.seal.seq === 6);
  let res = ar.verifyReceiptChain({ publicKey: pub, pinnedSeal: sealed.seal, requireSigned: true });
  assert.ok(res.ok, `intact ledger verifies against its own seal: ${JSON.stringify(res.errors)}`);
  const lines = fs.readFileSync(sb.ledger(), 'utf8').trim().split('\n');
  res = ar.verifyReceiptChain({ file: writeTmp(sb, lines.slice(0, 5)), publicKey: pub, pinnedSeal: sealed.seal, requireSigned: true });
  assert.ok(!res.ok && res.errors.some((e) => e.reason === 'pinned_head_not_in_chain'), JSON.stringify(res.errors));
});

test('pinned checkpoint: an existing but emptied ledger file cannot pass against a nonempty pinned seal', () => {
  const sb = makeSandbox();
  ar.generateEd25519Key();
  const pub = fs.readFileSync(path.join(sb.home, '.thumbgate', 'receipt-signing-ed25519.pem'), 'utf8');
  recordN(6);
  const sealed = ar.createReceiptSeal({ sealedAt: '2026-11-29T00:01:00Z' });
  assert.ok(sealed.ok && sealed.signed);
  const emptied = path.join(sb.work, 'emptied.jsonl');
  fs.writeFileSync(emptied, '');
  const res = ar.verifyReceiptChain({ file: emptied, publicKey: pub, pinnedSeal: sealed.seal, requireSigned: true });
  assert.ok(!res.ok && res.errors.some((e) => e.reason === 'pinned_head_not_in_chain'), JSON.stringify(res.errors));
});

test('policy snapshots: a caller-supplied policyHash that is not a SHA-256 hex string never reaches a file path', () => {
  const sb = makeSandbox();
  const evil = '../../outside-marker';
  ar.recordReceipt({ toolName: 'Bash', toolInput: 'cmd a', target: '/repo', decision: 'allow', idempotencyKey: 't-evil-' + Date.now(), policy: { policyHash: evil, thumbgateVersion: 'x' } });
  const outside = path.join(path.dirname(path.dirname(sb.ledger())), 'outside-marker.json');
  assert.ok(!fs.existsSync(outside), 'no file was written outside the policies directory');
  const dir = path.join(path.dirname(sb.ledger()), 'policies');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  assert.ok(files.every((f) => /^[0-9a-f]{64}\.json$/.test(f)), JSON.stringify(files));
});
