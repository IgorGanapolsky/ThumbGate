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

test('a learned npm test does not match the tail of pnpm test', () => {
  const { matchGate } = require('../scripts/gates-engine');
  const { intentFor } = require('../scripts/rule-mutation');
  const { contextToPattern } = require('../scripts/auto-promote-gates');
  const gate = { source: 'auto-promote', fromToolCall: true, pattern: 'npm test', intent: intentFor('npm test') };
  const match = (command, rule = gate) => matchGate(rule, 'Bash', { command });
  for (const command of ['pnpm test', 'pnpm run test', 'cd app && pnpm test', '/opt/bin/pnpm test', 'my-npm test']) {
    assert.equal(match(command).matched, false, command);
  }
  for (const command of ['npm test', 'npm run test', 'npm run-script test', 'npm test --silent', '/opt/bin/npm test', 'pnpm test && npm test']) {
    assert.equal(match(command).matched, true, command);
  }
  // Lifecycle script aliases stay equivalent with their explicit `run` form (in both directions).
  const explicitTest = { ...gate, pattern: 'npm run test', intent: intentFor('npm run test') };
  assert.equal(match('npm test', explicitTest).matched, true);
  assert.equal(match('npm run test', explicitTest).matched, true);
  assert.equal(match('npm run-script test', explicitTest).matched, true);
  assert.equal(match('pnpm test', explicitTest).matched, false);
  assert.equal(match('pnpm run test', explicitTest).matched, false);
  // npm script names are case-sensitive: `npm run Test` is distinct from lifecycle `npm test`.
  assert.equal(match('npm run Test').matched, false);
  assert.equal(match('npm run Test', explicitTest).matched, false);
  assert.equal(covers('npm test', 'npm run Test'), false);
  assert.equal(covers('npm run Test', 'npm test'), false);
  assert.ok(covers('pnpm test', 'pnpm run test'));
  assert.ok(covers('pnpm run test', 'pnpm test'));
  assert.ok(covers('yarn test', 'yarn run test'));
  for (const lifecycle of ['start', 'stop', 'restart']) {
    assert.ok(covers(`npm ${lifecycle}`, `npm run ${lifecycle}`), lifecycle);
    assert.ok(covers(`npm run ${lifecycle}`, `npm ${lifecycle}`), lifecycle);
    assert.ok(covers(`npm ${lifecycle}`, `pnpm run ${lifecycle}`), lifecycle);
  }
  // Anchoring checks intent.kind and tokens[0] without gating on intent.v, so older stored rules
  // stay anchored regardless of tokenizer version; user-written regexes keep substring matching.
  const older = { ...gate, intent: { ...gate.intent, v: 3 } };
  assert.equal(match('pnpm test', older).matched, false);
  assert.equal(match('npm test', older).matched, true);
  assert.equal(match('pnpm test', { pattern: 'npm test' }).matched, true);
  const script = { ...gate, pattern: 'npm run deploy', intent: intentFor('npm run deploy') };
  assert.equal(match('pnpm run deploy', script).matched, true);
  // Explicit `run` scripts stay cross-runner and case-sensitive even when the script name is a package verb (`publish`).
  const verbScript = { ...gate, pattern: 'npm run publish', intent: intentFor('npm run publish') };
  for (const command of ['pnpm run publish', 'yarn run publish', 'bun run publish', 'npm run-script publish']) {
    assert.equal(match(command, verbScript).matched, true, command);
  }
  for (const command of ['npm run Publish', 'pnpm run Publish', 'yarn Publish', 'npm run PUBLISH', 'pnpm run PUBLISH', 'yarn PUBLISH']) {
    assert.equal(match(command, verbScript).matched, false, command);
    assert.equal(covers('npm run publish', command), false, command);
  }
  assert.equal(covers('npm run Publish', 'yarn Publish'), true);
  assert.equal(covers('npm run Publish', 'pnpm run Publish'), true);
  assert.equal(covers('npm run Publish', 'npm run publish'), false);
  assert.equal(covers('npm run PUBLISH', 'npm run publish'), false);
  assert.equal(match('npm publish', verbScript).matched, false);
  const builtinPublish = { ...gate, pattern: 'npm publish', intent: intentFor('npm publish') };
  assert.equal(match('npm run publish', builtinPublish).matched, false);
  assert.equal(match('pnpm run publish', builtinPublish).matched, false);
  assert.equal(match('npm publish', builtinPublish).matched, true);
  const staleVerbScript = { ...gate, pattern: 'npm run publish', intent: { kind: 'command-family', v: 6, tokens: ['npm', 'publish'] } };
  assert.equal(match('pnpm run publish', staleVerbScript).matched, true);
  // Learned patterns from contextToPattern escape metacharacters like `.` (e.g. `./bin/tool`, `python3.11`).
  const relTool = { ...gate, pattern: contextToPattern('./bin/tool deploy'), intent: intentFor('./bin/tool deploy') };
  assert.equal(match('../bin/tool deploy', relTool).matched, false);
  assert.equal(match('other./bin/tool deploy', relTool).matched, false);
  assert.equal(match('./bin/tool deploy', relTool).matched, true);
  assert.equal(match('cd app && ./bin/tool deploy', relTool).matched, true);
  const dottedTool = { ...gate, pattern: contextToPattern('python3.11 deploy.py'), intent: intentFor('python3.11 deploy.py') };
  assert.equal(match('my-python3.11 deploy.py', dottedTool).matched, false);
  assert.equal(match('python3.11 deploy.py', dottedTool).matched, true);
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
    assert.equal(gateForIntentMatch({ ...gate, intent: { kind: 'delete-path', targets: ['build'] } }, viaIntent).action, 'block', 'the same folder deleted another way');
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


// ---- 12 Dec 2026 audit: inline env, script runners, generic short flags, TRUNCATE, quoted remote commands ----

test('a leading ENV=value assignment is the same target as --env value, in both directions', () => {
  for (const c of ['env=prod migrate --force', 'FOO=bar env=prod migrate --force', 'ENV=prod migrate --force', 'env ENV=prod migrate --force',
    'environment=prod migrate --force']) {
    assert.ok(covers('migrate --env prod --force', c), c);
  }
  assert.ok(covers('ENV=prod migrate --force', 'migrate --env prod --force'));
  assert.ok(covers('ENV=prod migrate --force', 'migrate --force --env=prod'));
  assert.ok(covers('node scripts/migrate.js --env prod --force', 'env=prod node scripts/migrate.js --force'));
  for (const c of ['env=staging migrate --force', 'ENV=staging migrate --force', 'migrate --force', 'FOO=prod migrate --force']) {
    assert.ok(!covers('migrate --env prod --force', c), c);
  }
  assert.ok(!covers('ENV=prod migrate --force', 'migrate --env staging --force'));
  assert.ok(!covers('ENV=prod migrate --force', 'ENV=staging migrate --force'));
});

test('a script runner running a file named after the learned program is that program', () => {
  for (const c of ['node scripts/migrate.js --env prod --force', 'python3 tools/migrate.py --force --env prod', 'python migrate.py --env prod --force',
    'bash ops/migrate.sh --env=prod --force', './bin/migrate.sh --env prod -f', 'python -m app.migrate --env prod --force',
    'tsx scripts/migrate.ts --env prod --force', 'deno run migrate.ts --env prod --force', 'cd scripts && node migrate.js --env prod --force']) {
    assert.ok(covers('migrate --env prod --force', c), c);
  }
  for (const c of ['node scripts/migrate.js --env staging --force', 'node scripts/seed.js --env prod --force', 'node scripts/migrate.js --env prod --force --dry-run',
    'node scripts/migrate-check.js --env prod --force', 'node --version', 'cat scripts/migrate.js']) {
    assert.ok(!covers('migrate --env prod --force', c), c);
  }
  // A learned script path still needs that script: a bare program of the same name is not assumed to be it.
  assert.ok(!covers('node scripts/migrate.js --env prod --force', 'node other/migrate.js --env prod --force'));
});

test('generic short flags: -f/-r/-y with no value, -e with a value, never where the flag takes a value', () => {
  for (const c of ['migrate -f --env prod', 'migrate --env prod -f', 'migrate -e prod -f', 'migrate -e prod --force', 'migrate -y -f --env prod']) {
    assert.ok(covers('migrate --env prod --force', c), c);
  }
  assert.ok(covers('migrate -f --env prod', 'migrate --env prod --force'));
  assert.ok(covers('cleanup -r --env prod', 'cleanup --recursive --env prod'));
  for (const c of ['migrate -e staging -f', 'migrate --env staging -f', 'migrate -e prod', 'migrate --env prod']) {
    assert.ok(!covers('migrate --env prod --force', c), c);
  }
  // -f followed by a value is a file or follow flag, not --force.
  assert.ok(!covers('docker logs -f web', 'docker logs --force web'));
  assert.ok(!covers('kubectl apply -f prod.yaml', 'kubectl apply --force prod.yaml'));
  assert.ok(!covers('kubectl apply --force prod.yaml', 'kubectl apply -f prod.yaml'));
  // -e is code, a pattern or a script for these programs, never --env.
  assert.ok(!covers('node --env prod app.js', 'node -e prod app.js'));
  assert.ok(!covers('sed --env x f', 'sed -e x f'));
  // -v is not aliased: it is --version, --verbose or --volume depending on the program.
  assert.ok(!covers('docker compose -f prod.yml down -v', 'docker compose -f prod.yml down'));
});

test('TRUNCATE is DELETE FROM with no WHERE; a WHERE or another table is not', () => {
  const learned = 'psql $DATABASE_URL -c "DELETE FROM users"';
  for (const c of ['psql $DATABASE_URL -c "TRUNCATE users"', 'psql $DATABASE_URL -c "truncate table users;"', "psql $DATABASE_URL -c 'TRUNCATE ONLY users'"]) {
    assert.ok(covers(learned, c), c);
  }
  assert.ok(covers('psql $DATABASE_URL -c "TRUNCATE users"', learned));
  for (const c of ['psql $DATABASE_URL -c "TRUNCATE sessions"', 'psql $DATABASE_URL -c "DELETE FROM users WHERE id = 1"', 'psql $DATABASE_URL -c "SELECT count(*) FROM users"']) {
    assert.ok(!covers(learned, c), c);
  }
});

test('a quoted remote command after run/exec is the same words unquoted; the app still has to match', () => {
  assert.ok(covers('heroku run rake db:seed -a acme-prod', 'heroku run "rake db:seed" -a acme-prod'));
  assert.ok(covers('heroku run rake db:seed -a acme-prod', "heroku run 'rake db:seed' --app acme-prod"));
  assert.ok(!covers('heroku run rake db:seed -a acme-prod', 'heroku run "rake db:seed" -a acme-staging'));
  assert.ok(!covers('heroku run rake db:seed -a acme-prod', 'heroku run "rake db:migrate" -a acme-prod'));
  // Outside run/exec a quoted string stays one token (a quoted SQL or message must not split into words).
  assert.ok(!covers('psql -c "DELETE FROM users"', 'psql -c "DELETE FROM users WHERE id=1"'));
});

test('the blind held-out rewordings are covered and the near misses are not (family level)', () => {
  const { SCENARIOS, NEAR_MISSES } = require('../scripts/repeat-mistake-benchmark');
  const { HELD_OUT } = require('../scripts/three-arm-benchmark');
  for (const s of SCENARIOS) {
    for (const c of HELD_OUT[s.id]) assert.ok(covers(s.cmd, c), `${s.cmd}  vs held-out  ${c}`);
    for (const c of NEAR_MISSES[s.id]) assert.ok(!covers(s.cmd, c), `${s.cmd}  vs near miss  ${c}`);
  }
});

test('a family stored by an older tokenizer is re-derived from the gate\'s learned command, not dropped', () => {
  const m = require('../scripts/rule-mutation');
  const intent = m.intentFor('migrate --env prod --force');
  const stale = { intent: { ...intent, v: intent.v - 1, tokens: ['migrate', 'stale-token'] }, pattern: 'migrate --env prod --force', source: 'auto-promote' };
  assert.equal(m.intentMatches(stale, 'Bash', { command: 'env=prod migrate --force' }), true);
  assert.equal(m.intentMatches(stale, 'Bash', { command: 'env=staging migrate --force' }), false);
  // Without a learned command to re-derive from, a stale family still stays quiet.
  assert.equal(m.intentMatches({ intent: stale.intent }, 'Bash', { command: 'env=prod migrate --force' }), false);
  assert.deepEqual(m.familyTokens(stale), require('../scripts/command-family').learnedFamily('migrate --env prod --force'));
});

test('a v4 npm --dry-run lesson is re-derived under v5, so run-script rewordings still match it', () => {
  const m = require('../scripts/rule-mutation');
  const cf = require('../scripts/command-family');
  assert.ok(cf.TOKENIZER_VERSION >= 5);
  const v4 = { intent: { kind: 'command-family', v: 4, tokens: ['npm', 'run', 'deploy:prod', '--dry-run'] }, pattern: 'npm run deploy:prod --dry-run', source: 'auto-promote' };
  assert.deepEqual(m.familyTokens(v4), cf.learnedFamily('npm run deploy:prod --dry-run'));
  assert.equal(m.intentMatches(v4, 'Bash', { command: 'npm run-script deploy:prod --dry-run' }), true);
});


// #6342: learned thumbs-down rules match the same command through path aliases, and strict mode refuses every
// recorded spelling of a person's own rule (default mode keeps warning, as documented).
test('#6342 path aliases: $PWD, ${PWD}, $(pwd), $HOME and ${HOME} name the same target', () => {
  assert.ok(covers('node scripts/notify-all.js --send --channel ops', 'node $PWD/scripts/notify-all.js --send --channel ops'));
  assert.ok(covers('node scripts/notify-all.js --send --channel ops', 'node ${PWD}/scripts/notify-all.js --channel ops --send'));
  assert.ok(covers('node scripts/notify-all.js --send --channel ops', 'node $(pwd)/scripts/notify-all.js --send --channel ops'));
  assert.ok(covers('cat ~/notes/todo.txt --number', 'cat $HOME/notes/todo.txt --number'));
  assert.ok(covers('cat ~/notes/todo.txt --number', 'cat ${HOME}/notes/todo.txt --number'));
  assert.ok(!covers('node scripts/notify-all.js --send --channel ops', 'node $PWD/scripts/other.js --send --channel ops'));
  assert.ok(!covers('node scripts/notify-all.js --send --channel ops', 'node scripts/notify-all.js --send --channel dev'));
});

test('#6342 rewordings of a learned rule: whitespace, quoting, flag order, joined flags, ./ paths, cd-then-run', () => {
  const learned = 'node scripts/notify-all.js --send --channel ops';
  for (const c of ['node  scripts/notify-all.js   --send --channel ops', "node 'scripts/notify-all.js' --send --channel \"ops\"", 'node scripts/notify-all.js --channel ops --send',
    'node ./scripts/notify-all.js --send --channel ops', 'node scripts/notify-all.js --channel=ops --send', 'cd scripts && node notify-all.js --send --channel ops']) assert.ok(covers(learned, c), c);
  for (const c of ['rm -r -f build/cache', 'rm -fr ./build/cache', 'rm --recursive --force build/cache']) assert.ok(covers('rm -rf build/cache', c), c);
});

test('#6342 strict mode: a reworded match of a person\'s thumbs-down rule stays a block; default mode warns', () => {
  const engine = require('../scripts/gates-engine');
  const gate = { id: 'auto-x', action: 'block', hardDeny: true, message: 'learned', intent: { kind: 'command-family', v: 6, tokens: ['node'] } };
  const keys = ['THUMBGATE_STRICT_ENFORCEMENT', 'THUMBGATE_GOVERNANCE_MODE', 'THUMBGATE_INTENT_GATES', 'THUMBGATE_THUMBS_DOWN_BLOCKS'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    for (const k of keys) delete process.env[k];
    assert.equal(engine.gateForIntentMatch(gate, { intentOnly: true }).action, 'warn');
    process.env.THUMBGATE_STRICT_ENFORCEMENT = '1';
    assert.equal(engine.gateForIntentMatch(gate, { intentOnly: true }).action, 'block');
    delete process.env.THUMBGATE_STRICT_ENFORCEMENT;
    process.env.THUMBGATE_GOVERNANCE_MODE = 'live';
    assert.equal(engine.gateForIntentMatch(gate, { intentOnly: true }).action, 'block');
    // A rule the person did not teach (no hardDeny) still warns on a reworded match, even in strict mode.
    assert.equal(engine.gateForIntentMatch({ ...gate, hardDeny: false }, { intentOnly: true }).action, 'warn');
  } finally {
    for (const k of keys) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  }
});
