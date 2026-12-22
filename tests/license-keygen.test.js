'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { generate } = require('../scripts/license-keygen');

test('license keygen writes a 0600 private key and returns only public material', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-keygen-'));
  const out = generate({ outDir: path.join(dir, 'keys') });
  assert.match(out.kid, /^tgk_[0-9a-f]{12}$/);
  assert.ok(out.publicPem.includes('BEGIN PUBLIC KEY'));
  assert.ok(!JSON.stringify(out).includes('PRIVATE'));
  assert.equal(fs.statSync(out.keyPath).mode & 0o777, 0o600);
  const priv = crypto.createPrivateKey(fs.readFileSync(out.keyPath));
  const sig = crypto.sign(null, Buffer.from('x'), priv);
  assert.ok(crypto.verify(null, Buffer.from('x'), crypto.createPublicKey(out.publicPem), sig));
});

test('license keygen refuses to write inside a git checkout', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-keygen-git-'));
  fs.mkdirSync(path.join(dir, '.git'));
  assert.throws(() => generate({ outDir: path.join(dir, 'keys') }), /git checkout/);
});

test('license keygen refuses a symlink that leads into a git checkout', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-keygen-link-'));
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'sub'));
  fs.symlinkSync(path.join(repo, 'sub'), path.join(dir, 'link'));
  assert.throws(() => generate({ outDir: path.join(dir, 'link', 'keys') }), /git checkout/);
  assert.equal(fs.existsSync(path.join(repo, 'sub', 'keys')), false);
});
