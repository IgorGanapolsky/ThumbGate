'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { signatureOf, invokesProgram, sameAttempt, similarKeys } = require('../scripts/failure-signature');

test('numbers, hashes and directories do not change the signature', () => {
  const a = signatureOf('cd /Users/a/proj && npm test -- --seed 91823 2>&1 | tail -5');
  const b = signatureOf('npm test -- --seed 4 > /dev/null');
  assert.equal(a.primary, 'npm test -- --seed <n>');
  assert.equal(a.primary, b.primary);
  assert.equal(signatureOf('git checkout 3f2a9c1b7d').primary, 'git checkout <hash>');
  assert.equal(signatureOf('node /a/b/build.js').primary, signatureOf('node ../x/build.js').primary);
});

test('wrappers are unwrapped so the gated command still matches', () => {
  const plain = signatureOf('npm run build').primary;
  assert.equal(signatureOf('sudo -u deploy env CI=1 npm run build').primary, plain);
  assert.equal(signatureOf('timeout 30 npm run build').primary, plain);
  assert.equal(signatureOf('cmd /c "npm run build"').primary, plain);
  assert.equal(signatureOf('bash -lc "npm run build"').primary, plain);
  assert.equal(signatureOf('FOO=1 BAR=2 npm run build').primary, plain);
});

test('chains and substitutions keep every real part', () => {
  const sig = signatureOf('cd app && npm ci && echo "$(git rev-parse HEAD)" ; npm run build');
  assert.ok(sig.keys.includes('npm ci'));
  assert.ok(sig.keys.includes('npm run build'));
  assert.ok(sig.keys.some((k) => k.startsWith('git rev-parse')));
  assert.equal(sig.primary, 'npm run build');
  assert.ok(!sig.keys.some((k) => k.startsWith('cd ')));
});

test('inline code is fingerprinted, not merged', () => {
  const a = signatureOf('node -e "console.log(1)"').primary;
  const b = signatureOf('node -e "process.exit(2)"').primary;
  assert.match(a, /^node -e <code:[0-9a-f]{8}>$/);
  assert.notEqual(a, b);
  assert.equal(a, signatureOf('node -e  "console.log(1)"').primary);
  assert.notEqual(signatureOf('python3 <<EOF\nprint(1)\nEOF').primary, signatureOf('python3 <<EOF\nprint(2)\nEOF').primary);
});

test('generic signatures are flagged so they are watched, never enforced', () => {
  assert.equal(signatureOf('ls').generic, true);
  assert.equal(signatureOf('./run 12 34 56').generic, true);
  assert.equal(signatureOf('npm run build').generic, false);
  assert.equal(signatureOf('').generic, true);
});

test('diagnostics are marked so they never block', () => {
  assert.equal(signatureOf('npx tsc --noEmit').diagnostic, true);
  assert.equal(signatureOf('pytest -x tests/').diagnostic, true);
  assert.equal(signatureOf('npm test').diagnostic, true);
  assert.equal(signatureOf('npm run build').diagnostic, false);
  assert.equal(signatureOf('npm run build && npm test').diagnostic, false);
});

test('invokesProgram matches what runs, not what is mentioned', () => {
  assert.equal(invokesProgram('bash ./scripts/deploy.sh --prod', 'deploy.sh'), true);
  assert.equal(invokesProgram('./deploy.sh', 'deploy.sh'), true);
  assert.equal(invokesProgram('cd x && sudo ./deploy.sh', 'deploy.sh'), true);
  assert.equal(invokesProgram('npm run deploy', 'deploy'), true);
  assert.equal(invokesProgram('cat ./deploy.sh', 'deploy.sh'), false);
  assert.equal(invokesProgram('grep -n deploy README.md', 'deploy'), false);
  assert.equal(invokesProgram('echo "run deploy later"', 'deploy'), false);
  assert.equal(invokesProgram('git commit -m "fix deploy"', 'deploy'), false);
  assert.equal(invokesProgram('node -e "deploy()"', 'deploy'), false);
  assert.equal(invokesProgram('docker push img', /^push$/), true);
});

test('near-identical attempts merge, different programs and different code do not', () => {
  assert.equal(similarKeys('npm run typecheck', 'npm run typechek'), true);
  assert.equal(similarKeys('npm run build', 'pnpm run build'), false);
  assert.equal(similarKeys('node -e <code:aaaaaaaa>', 'node -e <code:aaaaaaab>'), false);
  assert.equal(sameAttempt('cd a && npm run build', 'npm run build 2>&1'), true);
  assert.equal(sameAttempt('npm run build', 'npm run lint:fix'), false);
});

test('never throws on junk', () => {
  for (const junk of [null, undefined, 42, '"unterminated', '$(((', '|||', '&& &&', '\u0000']) {
    assert.doesNotThrow(() => signatureOf(junk));
    assert.doesNotThrow(() => invokesProgram(junk, 'x'));
  }
});

test('a trailing shell comment is not part of the signature', () => {
  assert.equal(signatureOf('npm run build # thumbgate:proceed').primary, 'npm run build');
});
