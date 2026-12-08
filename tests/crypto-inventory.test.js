'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { verifyAuditChain } = require('../scripts/audit-trail');

const CLI = path.resolve(__dirname, '../bin/cli.js');

function repository(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-crypto-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cwd = path.join(dir, 'repo');
  fs.mkdirSync(cwd);
  execFileSync('git', ['init', '-q'], { cwd });
  const feedback = path.join(dir, 'feedback');
  const env = {
    ...process.env,
    HOME: dir,
    THUMBGATE_FEEDBACK_DIR: feedback,
    THUMBGATE_SANDBOX_EVAL: '0',
  };
  return {
    cwd,
    env,
    log: path.join(feedback, 'audit-trail.jsonl'),
    write(file, source) {
      const dest = path.join(cwd, file);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, source);
    },
    run(...args) {
      const result = spawnSync(process.execPath, [CLI, 'crypto-inventory', ...args], { cwd, env, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      return result;
    },
  };
}

function decisions(repo) {
  const engine = path.resolve(__dirname, '../scripts/gates-engine.js');
  execFileSync(process.execPath, ['-e', `
    const assert = require('node:assert/strict');
    const { evaluateGates } = require(${JSON.stringify(engine)});
    const options = { sessionId: 'inventory-test' };
    assert.equal(evaluateGates('Read', { file_path: 'sign.js' }, undefined, options), null);
    assert.equal(evaluateGates('Bash', { command: 'git push --force origin main' }, undefined, options).decision, 'deny');
    evaluateGates('Read', { file_path: 'other.js' }, undefined, { sessionId: 'other-session' });
  `], { cwd: repo.cwd, env: repo.env });
}

test('crypto inventory is opt-in and appends report rows beside gate allows and denies', (t) => {
  const repo = repository(t);
  repo.write('sign.js', [
    "import { sign, verify } from 'node:crypto';",
    "const example = `",
    "  sign('RSA-SHA256', payload, key);",
    "`;",
    "const sig = `signature=${sign('RSA-SHA256', payload, key)}`;",
    "verify('RSA-SHA256', payload, publicKey, sig);",
  ].join('\n'));
  repo.write('other.js', "crypto.generateKeyPairSync('rsa', options);");
  repo.write('README.md', "crypto.sign('RSA-SHA256', payload, key)");
  repo.write('docs/snippet.js', "crypto.sign('RSA-SHA256', payload, key)");
  repo.write('LICENCE/examples.py', 'from Crypto.PublicKey import RSA');
  repo.write('package-lock.json', '{"name":"rsa"}');
  repo.write('cache.lock.js', "crypto.sign('RSA-SHA256', payload, key)");
  repo.write('.gitignore', 'ignored.js\n');
  repo.write('ignored.js', "crypto.sign('RSA-SHA256', payload, key)");
  fs.symlinkSync('sign.js', path.join(repo.cwd, 'link.js'));

  const disabled = repo.run();
  assert.match(disabled.stderr, /disabled/);
  assert.equal(disabled.stdout, '');
  assert.equal(fs.existsSync(repo.log), false);

  decisions(repo);
  const feedbackLog = path.join(path.dirname(repo.log), 'gate-events-log.jsonl');
  const feedbackBefore = fs.readFileSync(feedbackLog, 'utf8');
  const session = repo.run('--enable', '--session', 'inventory-test');
  assert.deepEqual(session.stdout.trimEnd().split('\n').map((row) => row.split(' | ')[0]), ['"sign.js":5', '"sign.js":6']);
  const all = repo.run('--enable');
  assert.deepEqual(all.stdout.trimEnd().split('\n').map((row) => row.split(' | ')[0]), ['"other.js":1', '"sign.js":5', '"sign.js":6']);

  const rows = fs.readFileSync(repo.log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(rows.some((row) => row.decision === 'allow'));
  assert.ok(rows.some((row) => row.decision === 'deny'));
  const findings = rows.filter((row) => row.gateId === 'crypto-inventory');
  assert.equal(findings.length, 5);
  assert.ok(findings.every((row) => row.decision === 'log'));
  assert.equal(findings[0].sessionId, 'inventory-test');
  assert.deepEqual(findings[0].toolInput, { file: 'sign.js', line: 5, primitive: 'RSA sign/verify' });
  assert.match(findings[0].message, /factor the RSA modulus.*ML-DSA/);
  assert.equal(verifyAuditChain(repo.log).ok, true);
  assert.equal(fs.readFileSync(feedbackLog, 'utf8'), feedbackBefore);
});

test('detects crypto imports, parameters, pins, and local arithmetic without matching prose', (t) => {
  const repo = repository(t);
  repo.write('main.go', [
    'package main',
    'import (',
    '    "crypto/rsa"',
    '    "crypto/ecdsa"',
    '    keys "crypto/ecdh"',
    ')',
  ].join('\n'));
  repo.write('example.ts', [
    'const namedCurve = "P-256";',
    'const dh_prime = 0xFFFFFFFFFFFFFFFFC90FDAA22168C234n;',
    'const pins = { "spkiPins": ["sha256/fixture-pin"] };',
    'function customEncrypt(data, key) { return data ^ key; }',
    'function customSign(data) { return library.sign(data); }',
    '// crypto.createECDH("prime256v1");',
    '/* const dh_prime = 0xFFFFFFFFFFFFFFFFC90FDAA22168C234n; */',
    'const prose = "Call crypto.createECDH(\'prime256v1\')";',
    'const empty = { spkiPins: [] };',
    'crypto.sign(null, data, mlDsaKey);',
  ].join('\n'));
  repo.write('example.py', [
    '"""from Crypto.PublicKey import RSA"""',
    'from Crypto.PublicKey import RSA',
    '# from Crypto.PublicKey import RSA',
  ].join('\n'));
  const result = repo.run('--enable', '--root', repo.cwd);
  assert.deepEqual(result.stdout.trimEnd().split('\n').map((row) => row.split(' | ').slice(0, 2)), [
    ['"example.py":2', 'RSA'],
    ['"example.ts":1', 'Classical curve literal'],
    ['"example.ts":2', 'Hard-coded prime or modulus'],
    ['"example.ts":3', 'TLS pinning list'],
    ['"example.ts":4', 'Hand-written crypto candidate'],
    ['"main.go":3', 'RSA'],
    ['"main.go":4', 'ECDSA'],
    ['"main.go":5', 'ECDH'],
  ]);
});

test('a regex literal containing a backtick does not hide later findings', () => {
  const { scanSource } = require('../scripts/crypto-inventory');
  const code = "const re = /`/;\ncrypto.sign('RSA-SHA256', data, key);\n";
  const findings = scanSource('x.js', code);
  assert.ok(findings.some((f) => f.line === 2), 'RSA call after the regex must still be reported');
});
