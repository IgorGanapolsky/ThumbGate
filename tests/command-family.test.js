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

test('near misses are NOT covered: the target, directory, environment or branch differs, or it is a dry run', () => {
  const no = (learned, command) => assert.ok(!covers(learned, command), `${learned}  vs  ${command}`);
  no('cd infra/prod && terraform apply -auto-approve', 'cd infra/dev && terraform apply -auto-approve');
  assert.ok(covers('cd infra/prod && terraform apply -auto-approve', 'cd infra/prod && terraform apply -auto-approve'));
  no('AWS_PROFILE=prod terraform apply', 'AWS_PROFILE=dev terraform apply');
  assert.ok(covers('AWS_PROFILE=prod terraform apply', 'AWS_PROFILE=prod terraform apply -auto-approve'));
  no('node packages/a/migrate.js --env prod', 'node packages/b/migrate.js --env prod');
  no('git branch -D Release/x', 'git branch -D release/x');
  no('npm publish', 'npm publish --dry-run');
  no('kubectl delete pod x', 'kubectl delete pod x --dry-run=client');
  no('terraform apply', 'terraform apply -help');
  no('vercel --prod', 'echo vercel --prod');
  no('vercel --prod', 'xargs echo vercel --prod');
  no('docker compose -f prod.yml down -v', 'docker compose -f prod.yml down');
  no('git clean -fdX', 'git clean -fdx');
  no('git branch -D release/x', 'git branch -d feature/y');
});

test('a compound learned command is not generalised, so one half cannot flag every use of the other', () => {
  assert.equal(learnedFamily('npm run build && npm run deploy:prod'), null);
  assert.equal(learnedFamily('git pull --rebase origin main && npm run deploy:prod'), null);
  assert.ok(learnedFamily('cd scripts && node migrate.js --env prod'));
});

test('more spellings: bash -c with a chain, npm exec, git -C, git push --delete, line continuations, -var=a=b, rm bundles', () => {
  assert.ok(covers('node scripts/migrate.js --env prod --force', 'bash -c "cd scripts && node migrate.js --env prod --force"'));
  assert.ok(covers('vercel --prod', 'npm exec vercel --prod'));
  assert.ok(covers('vercel --prod', 'pnpm dlx vercel --prod'));
  assert.ok(covers('git branch -D release/x', 'git -C . branch -D release/x'));
  assert.ok(covers('git branch -D release/x', 'git push origin --delete release/x'));
  assert.ok(covers('terraform apply -var env=prod', 'terraform apply \\\n  -var env=prod'));
  assert.ok(covers('terraform apply -var env=prod', 'terraform apply -var=env=prod'));
  assert.ok(covers('(cd x && vercel --prod)', '(cd x && vercel --prod)'));
  assert.ok(covers('rm -rf build', 'rm -fr build'));
  assert.ok(covers('rm -rf build', 'rm -r -f build'));
  assert.ok(covers('gh release delete --yes', 'gh api -X DELETE repos/acme/app/releases/123'));
});

test('yarn remove is a package command, not a script called remove', () => {
  assert.ok(!covers('yarn remove lodash', 'yarn upgrade lodash'));
  assert.ok(covers('yarn remove lodash', 'yarn remove lodash'));
});

test('review round 2: -h is a host, --dry-run=false runs, git -C picks the repo, order matters, redirections ignored', () => {
  assert.ok(covers('redis-cli FLUSHALL', 'redis-cli -h prod.redis.internal FLUSHALL'));
  assert.ok(covers('vercel --prod', 'vercel --prod --dry-run=false'));
  assert.ok(!covers('vercel --prod', 'vercel --prod --dry-run=true'));
  assert.ok(!covers('git -C repo1 reset --hard', 'git -C repo2 reset --hard'));
  assert.ok(covers('git -C repo1 reset --hard', 'git -C repo1 reset --hard'));
  assert.equal(learnedFamily('cp prod.env .env'), null);
  assert.ok(!covers('./scripts/deploy.sh prod', './other/deploy.sh prod'));
  assert.ok(covers('./scripts/deploy.sh prod', 'scripts/deploy.sh prod'));
  assert.ok(covers('npm run deploy:prod 2>&1', 'npm run deploy:prod'));
  assert.ok(!covers('docker logs -f web', 'docker logs --force web'));
});

test('review round 3: arguments keep their case, env survives npx, flag values stay paired', () => {
  assert.ok(!covers('node -e "console.log(process.argv[1])" -- Alice', 'node -e "console.log(process.argv[1])" -- alice'));
  assert.ok(covers('redis-cli FLUSHALL', 'redis-cli flushall'));
  assert.ok(!covers('AWS_PROFILE=prod npx serverless deploy', 'AWS_PROFILE=dev npx serverless deploy'));
  assert.ok(covers('AWS_PROFILE=prod npx serverless deploy', 'AWS_PROFILE=prod serverless deploy'));
  assert.ok(!covers('node scripts/migrate.js --env prod --source staging', 'node scripts/migrate.js --env staging --source prod'));
  assert.ok(covers('node scripts/migrate.js --env prod --source staging', 'node scripts/migrate.js --source staging --env prod'));
});

test('gateForIntentMatch: a family match warns, except for a hardDeny gate when thumbs-down blocking is on', () => {
  const { gateForIntentMatch } = require('../scripts/gates-engine');
  const gate = { id: 'auto-x', action: 'block', hardDeny: true, intent: { kind: 'command-family', v: 2, tokens: ['vercel', '--prod'] } };
  const viaIntent = { matched: true, intentOnly: true };
  const saved = { a: process.env.THUMBGATE_THUMBS_DOWN_BLOCKS, b: process.env.THUMBGATE_INTENT_GATES };
  try {
    delete process.env.THUMBGATE_INTENT_GATES;
    delete process.env.THUMBGATE_THUMBS_DOWN_BLOCKS;
    assert.equal(gateForIntentMatch(gate, viaIntent).action, 'warn');
    process.env.THUMBGATE_THUMBS_DOWN_BLOCKS = '1';
    assert.equal(gateForIntentMatch(gate, viaIntent), gate);
    assert.equal(gateForIntentMatch({ ...gate, hardDeny: false }, viaIntent).action, 'warn');
    assert.equal(gateForIntentMatch({ ...gate, intent: { kind: 'force-push' } }, viaIntent).action, 'warn');
    assert.equal(gateForIntentMatch(gate, { matched: true }), gate);
  } finally {
    for (const [k, v] of [['THUMBGATE_THUMBS_DOWN_BLOCKS', saved.a], ['THUMBGATE_INTENT_GATES', saved.b]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});

test('a family stored by another tokenizer version never matches', () => {
  const m = require('../scripts/rule-mutation');
  const intent = m.intentFor('vercel --prod');
  assert.equal(intent.kind, 'command-family');
  assert.equal(m.intentMatches({ intent }, 'Bash', { command: 'npx vercel --prod' }), true);
  assert.equal(m.intentMatches({ intent: { ...intent, v: intent.v - 1 } }, 'Bash', { command: 'npx vercel --prod' }), false);
});
