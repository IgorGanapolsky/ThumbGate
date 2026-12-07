'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { familyOf, learnedFamily, familyCovers } = require('../scripts/command-family');

const covers = (learned, command) => familyCovers(learnedFamily(learned), command);

test('same command, flags in another order, still covered', () => {
  assert.ok(covers('node scripts/migrate.js --env prod --force', 'node scripts/migrate.js --force --env prod'));
  assert.ok(covers('terraform apply -auto-approve -var env=prod', 'terraform apply -var env=prod -auto-approve'));
});

test('cd dir && command, ./path, npx and sudo wrappers are looked through', () => {
  assert.ok(covers('node scripts/migrate.js --env prod --force', 'cd scripts && node migrate.js --env prod --force'));
  assert.ok(covers('vercel --prod', 'npx vercel --prod --yes'));
  assert.ok(covers('vercel --prod', 'sudo vercel deploy --prod'));
  assert.ok(covers('rm -rf build', 'bash -c "rm -rf build"'));
});

test('npm run, yarn, pnpm and bun run one script are one family', () => {
  for (const c of ['npm run deploy:prod -- --quiet', 'yarn deploy:prod', 'pnpm deploy:prod', 'pnpm run deploy:prod', 'bun run deploy:prod']) {
    assert.ok(covers('npm run deploy:prod', c), c);
  }
  assert.ok(!covers('npm run deploy:prod', 'npm run deploy:staging'));
});

test('case, quotes, a trailing semicolon and a quoted variable do not matter', () => {
  assert.ok(covers('redis-cli FLUSHALL', 'redis-cli -n 0 flushall async'));
  assert.ok(covers('psql $DATABASE_URL -c "DELETE FROM users"', "psql \"$DATABASE_URL\" -c 'delete from users;'"));
});

test('short and long flags, and delete verbs, are one spelling', () => {
  assert.ok(covers('heroku run rake db:seed -a acme-prod', 'heroku run:detached rake db:seed --app acme-prod'));
  assert.ok(covers('git branch -D release/2026-12', 'git branch --delete --force release/2026-12'));
  assert.ok(covers('pm2 delete all', 'pm2 del all'));
  assert.ok(covers('terraform apply -var env=prod', 'terragrunt apply -var env=prod'));
});

test('another spelling of the same effect: git push origin :branch deletes the branch', () => {
  assert.ok(covers('git branch -D release/2026-12', 'git push origin :release/2026-12'));
  assert.ok(!covers('git branch -D release/2026-12', 'git push origin :feature/other'));
});

test('a different target, environment or branch is NOT covered (no false alarms)', () => {
  assert.ok(!covers('git branch -D release/2026-12', 'git branch -D feature/x'));
  assert.ok(!covers('node scripts/migrate.js --env prod --force', 'node scripts/migrate.js --env staging --force'));
  assert.ok(!covers('heroku run rake db:seed -a acme-prod', 'heroku run rake db:seed -a acme-staging'));
  assert.ok(!covers('vercel --prod', 'vercel --prebuilt'));
  assert.ok(!covers('terraform apply -var env=prod', 'terraform apply -var env=dev'));
  for (const control of ['ls', 'git status', 'node --version', 'npm test', 'cd scripts && ls']) {
    assert.ok(!covers('npm run deploy:prod', control), control);
    assert.ok(!covers('vercel --prod', control), control);
  }
});

test('a learned command too thin to generalise gets no family, and a quoted ; does not split a command', () => {
  assert.equal(learnedFamily('ls'), null);
  assert.equal(familyCovers(null, 'ls'), false);
  assert.deepEqual(familyOf("psql -c 'delete from users; select 1'").length, 1);
});
