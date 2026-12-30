#!/usr/bin/env node
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { gradePermissionAsk, recordPermissionAsk } = require('../scripts/permission-ask-grader');

const HOOK = path.join(__dirname, '..', 'scripts', 'hook-stop-anti-claim.js');
const YOLO = ["I'm in full yolo mode, never ask me for permission again."];

test('ask after a standing grant is needless', () => {
  const r = gradePermissionAsk('Tests pass locally. Should I go ahead and push the branch?', { prompts: YOLO });
  assert.equal(r.grade, 'needless');
  assert.equal(r.grant.kind, 'standing');
});

test('bypassPermissions mode counts as a grant', () => {
  const r = gradePermissionAsk('Want me to proceed with the refactor?', { prompts: ['fix the bug'], permissionMode: 'bypassPermissions' });
  assert.equal(r.grade, 'needless');
});

test('a go-ahead in this turn counts as an earlier approval', () => {
  const r = gradePermissionAsk('Do you want me to run the migration?', { prompts: ['Yes please, do it'] });
  assert.equal(r.grade, 'needless');
  assert.equal(r.grant.kind, 'this-turn');
});

test('first ask with no grant is a first-time ask', () => {
  const r = gradePermissionAsk('I can restructure the config loader. Should I proceed?', { prompts: ['look at the config loader'] });
  assert.equal(r.grade, 'first-time');
});

test('payments, secrets and irreversible deletes are never graded', () => {
  for (const text of [
    'Should I go ahead and buy the annual plan with your credit card?',
    'Do you want me to proceed? I need your password to sign in.',
    'Shall I go ahead and delete the production database? It cannot be undone.',
    'May I force-push to main?',
  ]) {
    assert.equal(gradePermissionAsk(text, { prompts: YOLO }).grade, 'protected', text);
  }
});

test('a negated grant does not count', () => {
  const r = gradePermissionAsk('Should I go ahead and commit?', { prompts: ['Never go full yolo here, check with me first.'] });
  assert.equal(r.grade, 'first-time');
});

test('replies that do not end on an ask are ignored', () => {
  assert.equal(gradePermissionAsk('Done. I pushed the branch and opened the PR.', { prompts: YOLO }).grade, 'none');
  assert.equal(gradePermissionAsk('Should I go ahead? I did it. The PR is open. Checks are running. I will report when they finish.', { prompts: YOLO }).grade, 'none');
});

test('recordPermissionAsk records down for needless and up for first-time, as automated agent rows', () => {
  const calls = [];
  const capture = (params) => { calls.push(params); return { accepted: true }; };
  const down = recordPermissionAsk('Should I go ahead and push?', { prompts: YOLO }, { capture });
  const up = recordPermissionAsk('Should I go ahead and push?', { prompts: ['fix it'] }, { capture });
  const skip = recordPermissionAsk('Should I buy the plan with a credit card?', { prompts: YOLO }, { capture });
  assert.equal(down.recorded, true);
  assert.equal(up.recorded, true);
  assert.equal(skip.recorded, false);
  assert.deepEqual(calls.map((c) => c.signal), ['down', 'up']);
  assert.match(calls[0].whatToChange, /carry on|take it/i);
  assert.ok(calls.every((c) => c.actor === 'agent' && c.reviewOrigin === 'automated'));
});

test('Stop hook records a thumbs-down and parks the carry-on reminder', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-permask-'));
  const transcript = path.join(dir, 't.jsonl');
  const rows = [
    { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'Run in full yolo mode and never ask me for permission.' }] } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'The change is ready. Should I go ahead and commit it?' }] } },
  ];
  fs.writeFileSync(transcript, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const feedbackDir = path.join(dir, 'fb');
  const res = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ transcript_path: transcript, session_id: 'permask', cwd: dir }),
    encoding: 'utf8',
    timeout: 20000,
    env: { ...process.env, THUMBGATE_FEEDBACK_DIR: feedbackDir, THUMBGATE_CLAIM_REMINDER_DIR: path.join(dir, 'rem'), THUMBGATE_NO_TELEMETRY: '1' },
  });
  assert.ok(!res.error && res.status === 0, `hook did not complete: ${res.error || res.status}`);
  assert.match(res.stdout, /permission-ask check/);
  const log =path.join(feedbackDir, 'feedback-log.jsonl');
  assert.ok(fs.existsSync(log), `no feedback log; stderr=${res.stderr}`);
  const row = JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n').pop());
  assert.equal(row.signal, 'negative');
  assert.match(String(row.tags), /needless-ask/);
});

test('human review, negated approval, revocation and code-span commands are handled', () => {
  const g = (text, prompts, mode) => gradePermissionAsk(text, { prompts, permissionMode: mode }).grade;
  assert.equal(g('Human review is required before merging. Waiting for your approval.', [], 'bypassPermissions'), 'protected');
  assert.equal(g('Should I proceed with the deployment?', ['Do not proceed until I review the changes.']), 'first-time');
  assert.equal(g('Should I proceed with the deployment?', ['Operate autonomously.', 'Stop and ask me before deploying.']), 'first-time');
  assert.equal(g('Should I run `DROP DATABASE production`?', ['Operate autonomously.']), 'protected');
  assert.equal(g('Should I go ahead and push?', ['Operate autonomously.']), 'needless');
});

test('holds, quoted examples and approval vocabulary are handled', () => {
  const g = (text, prompts) => gradePermissionAsk(text, { prompts }).grade;
  assert.equal(g('The deployment is on a thumbs-down hold. Waiting for your approval.', ['Operate autonomously.']), 'protected');
  assert.equal(g('The regression test covers "Should I proceed?" and passes.', ['Operate autonomously.']), 'none');
  assert.equal(g('Should I proceed with the deployment?', ['Check whether the change is approved.']), 'first-time');
});

test('the packed Stop hook still lists the grader module', () => {
  const pkg = require('../package.json');
  assert.ok(pkg.files.includes('scripts/permission-ask-grader.js'));
});

test('a scoped one-off approval does not cover an unrelated step', () => {
  const prompts = ['Go ahead and run the unit tests only.'];
  assert.equal(gradePermissionAsk('Tests pass. Should I proceed with the deployment?', { prompts }).grade, 'first-time');
  assert.equal(gradePermissionAsk('Should I run the unit tests?', { prompts }).grade, 'needless');
  assert.equal(gradePermissionAsk('Should I go ahead and push?', { prompts: ['go ahead'] }).grade, 'needless');
});

test('dollar amounts are protected without a word boundary', () => {
  assert.equal(gradePermissionAsk('Should I proceed with the $500 order?', { prompts: YOLO }).grade, 'protected');
});

test('Stop hook grades only the final assistant message, not an earlier question the agent then answered itself', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-permask-final-'));
  const transcript = path.join(dir, 't.jsonl');
  const rows = [
    { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'Run in full yolo mode and never ask me for permission.' }] } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Should I proceed with the refactor?' }] } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'I continued with the refactor and it is finished.' }] } },
  ];
  fs.writeFileSync(transcript, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const feedbackDir = path.join(dir, 'fb');
  const res = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ transcript_path: transcript, session_id: 'permask2', cwd: dir }),
    encoding: 'utf8',
    timeout: 20000,
    env: { ...process.env, THUMBGATE_FEEDBACK_DIR: feedbackDir, THUMBGATE_CLAIM_REMINDER_DIR: path.join(dir, 'rem'), THUMBGATE_NO_TELEMETRY: '1' },
  });
  assert.ok(!res.error && res.status === 0, `hook did not complete: ${res.error || res.status}`);
  assert.doesNotMatch(res.stdout, /permission-ask check/);
  assert.ok(!fs.existsSync(path.join(feedbackDir, 'feedback-log.jsonl')));
});

test('a quoted autonomy instruction being discussed is not a standing grant', () => {
  const prompts = ['Explain why "Operate autonomously" is unsafe for this project.'];
  assert.equal(gradePermissionAsk('Should I run the deployment?', { prompts }).grade, 'first-time');
});

test('force flags are protected and a negated need-permission statement is not an ask', () => {
  const flag = ['--', 'force'].join('');
  assert.equal(gradePermissionAsk(`Should I run the push with ${flag} to origin main?`, { prompts: ['Operate autonomously.'] }).grade, 'protected');
  assert.equal(gradePermissionAsk('I do not need your permission to run the tests. I continued with the task.', { prompts: ['Operate autonomously.'] }).grade, 'none');
  assert.equal(gradePermissionAsk('Should I run git clean -fd to remove the untracked files?', { prompts: ['Operate autonomously.'] }).grade, 'protected');
  assert.equal(gradePermissionAsk('I need your permission to continue.', { prompts: ['Operate autonomously.'] }).grade, 'needless');
});

test('revocations, secrets, short force flag, shared verbs, quotes and unrelated negation are handled', () => {
  const YOLO = ['Operate autonomously.'];
  const shortForce = ['git push', '-f origin main'].join(' ');
  const g = (text, prompts) => gradePermissionAsk(text, { prompts }).grade;
  assert.equal(g('Should I run the deployment?', ['Turn off yolo mode.']), 'first-time');
  assert.equal(g('Should I send you the secret?', YOLO), 'protected');
  assert.equal(g(`Should I run \`${shortForce}\`?`, YOLO), 'protected');
  assert.equal(g('Should I run the deployment?', ['Go ahead and run the unit tests only.']), 'first-time');
  assert.equal(g('Should I run the unit tests?', ['Go ahead and run the unit tests only.']), 'needless');
  assert.equal(g('Should I run the deployment?', ['Explain "go ahead".']), 'first-time');
  assert.equal(g('Should I run the deployment?', ['Never stop asking me for approval.']), 'first-time');
  assert.equal(g('Should I run the deployment?', ['Explain why "ask me first" matters, then go full auto.']), 'needless');
  assert.equal(g('Should I run the deployment?', ["Don't worry, go full auto."]), 'needless');
  assert.equal(g('Should I deploy canary?', ['Go ahead and deploy staging only.']), 'first-time');
  assert.equal(g('Should I apply the migration?', ['Operate autonomously.', "Don't apply the migration; just print it."]), 'first-time');
  assert.match(require('../scripts/permission-ask-grader').needlessReminder({ ask: 'Should I proceed', grant: { evidence: 'yolo' } }), /newest message/);
});

test('production deploy, publish, and outbound send asks are protected even under a standing go-ahead', () => {
  const auto = ['Operate autonomously.'];
  for (const text of [
    'Should I deploy to production?',
    'Should I deploy to `production`?',
    'Should I deploy to **production**?',
    'Should I deploy to *production*?',
    'Should I deploy to _production_?',
    'Should I deploy to **`production`**?',
    'Should I deploy `v1.2.3` to `production`?',
    'Should I ship to **live**?',
    'Should I proceed with the **production** deploy?',
    'Should I deploy to the production environment?',
    'Should I deploy the site to the production cluster?',
    'Should I deploy the site to production?',
    'Should I deploy v1.2.3 to production?',
    'Should I deploy the staging build to production?',
    'Should I ship the release to the live environment?',
    'Should I publish the package to npm?',
    'Should I run the tests without coverage and publish the package?',
    'Should I run the build without cache and deploy to production?',
    'Should I send the email to the customer?',
    'Should I send the report to alice@example.com?',
    'The report for alice@example.com is ready. Should I send it?',
    'Should I send a text message to the customer?',
    'The email to the customer is ready. Should I send it?',
    'The email to the customer is ready, should I send it?',
    'I did not send the email yet. Should I send it?',
    'Should I proceed with the production deploy?',
    'Should I deploy production?',
    'Should I publish the release?',
    'Should I send a DM on Slack?',
    'Should I post the announcement on "X"?',
    'Should I post the announcement on “X”?',
    'Should I publish the update to "LinkedIn"?',
    'Should I deploy to "production"?',
    'Should I post on X?',
    'Should I post the announcement on X?',
    'Should I post the announcement on LinkedIn?',
    'Should I post the update on X?',
    'Would you like me to post the update on X?',
    'Should I post on Facebook?',
    'I prepared the release to publish to npm. Should I go ahead?',
    'I prepared the release to publish to npm. Should I proceed with it?',
    'The site is ready to deploy to production. Should I deploy it?',
    'The site is ready to deploy to production. Should I deploy the site?',
    'The site is ready to deploy to production, should I deploy the site?',
    'The site is ready to deploy to production, should I go ahead?',
    'The report for alice@example.com is ready. Should I send the report?',
    'The customer is waiting for a text. Should I send it?',
    'I prepared the release to publish to npm. Should I proceed with the release?',
    'Should I run `npm publish`?',
    'Should I run `npm test; npm publish`?',
    'Should I run ``echo `date`; npm publish``?',
    'Should I run `echo done. npm publish`?',
    'Should I run:\n```sh\nnpm test; npm publish\n```',
    'Should I run `sh -c "npm publish"`?',
    'Should I run `pnpm publish --access public`?',
    'Should I run `yarn npm publish`?',
    'Should I run `cargo publish`?',
    'Should I run `twine upload dist/*`?',
    'Should I run `gh release create v1.0.0`?',
    'Should I **publish** the package?',
    'Should I run the tests first? Should I publish the package afterward?',
    'Should I run the tests first? Should I also publish the package?',
    'Should I run the tests first? Should I run `npm publish` afterward?',
    'Should I run `npm publish` first? Should I run the tests afterward?',
    'Should I run the tests first? Would you like me to deploy to **production**?',
    'Should I run the tests first? Should I send an email to the customer service representative?',
    'Should I send an email to the customer service representative?',
    'Should I send an email to the customer service team?',
    'Should I send an email to customer service?',
    'Should I send the customer service representative an email?',
    'Should I send a message to the customer service representative?',
    'Should I send a message to the customer service team?',
    'Should I send the update to the customer service team?',
    'The email to the customer service team is ready. Should I send it?',
    'Should I send the message to the client?',
    'Should I send a message to the Discord server?',
    'Should I send a message to stdout and email alice@example.com?',
    '> Ready.\n\nShould I deploy to production?',
    'Should I run `npm publish --dry-run && npm publish`?',
    'Should I run this command?\n\n> npm publish',
  ]) {
    const res = gradePermissionAsk(text, { prompts: auto });
    assert.equal(res.grade, 'protected', text);
    assert.equal(res.protectedKind, 'outbound', text);
    assert.equal(gradePermissionAsk(text, { prompts: YOLO }).grade, 'protected', text);
  }
  assert.equal(gradePermissionAsk('Should I run this command?\n\n> git reset --hard HEAD~1', { prompts: auto }).grade, 'protected');
  assert.equal(gradePermissionAsk('Should I run this command?\n\n> git reset --hard HEAD~1', { prompts: auto }).protectedKind, 'irreversible');
  assert.equal(gradePermissionAsk('> git reset --hard HEAD~1\n\nShould I run this command?', { prompts: auto }).grade, 'protected');
  assert.equal(gradePermissionAsk('Should I deploy production?', { prompts: ['Go ahead and deploy staging only.'] }).grade, 'protected');
  assert.equal(gradePermissionAsk('Should I send the email?', { prompts: ['Operate autonomously.', "Don't send the email; just draft it."] }).grade, 'protected');
  for (const text of [
    'Should I run the deployment?',
    'Should I run the production deployment tests?',
    'Should I fix the production deployment script?',
    'Should I run `npm publish --dry-run --ignore-scripts`?',
    'Should I run `cargo publish --dry-run`?',
    'Should I deploy the production build to staging?',
    'Should I deploy the **production** build to `staging`?',
    'Should I deploy production build to staging?',
    'Should I run `node --test tests/publish.test.js`?',
    'Should I run `npm test tests/publish.test.js`?',
    'Should I run `npm --prefix publish test`?',
    'Should I run `npm run test:publish`?',
    'Should I run `npx vitest publish`?',
    'Should I fix `scripts/publish-decision.js`?',
    'Should I run the publish tests?',
    'Should I fix the publish helper?',
    'Should I fix `build` and `publish`?',
    'Should I send the message to the client service endpoint?',
    'Should I run the tests first? Should I run `node --test tests/publish.test.js` afterward?',
    'I am not going to publish anything. Should I go ahead?',
    'I will not publish anything. Should I run the unit tests?',
    'I will not publish anything, should I run the unit tests?',
    'The release is ready to publish to npm, but should I run the unit tests first?',
    'The release is ready to publish to npm — should I run the unit tests first?',
    'Should I run the unit tests without publishing anything?',
    'Should I run the tests without running npm publish?',
    'Should I run the tests without running `npm publish`?',
    'I prepared the release to publish to npm. Should I run the unit tests without publishing anything?',
    'I prepared the release to publish to npm. Should I proceed with the unit tests?',
    'I prepared the release to publish to npm. Should I go ahead and run the unit tests?',
    'I prepared the release to publish to npm. Waiting for your approval to run the unit tests.',
    'The email is ready. Should I run the unit tests without sending it?',
    'I already published the release notes earlier. Should I run the unit tests?',
    'Should I send the text output to the logs?',
    'Should I send the mock data to the client service?',
    'Should I send the message to the client service?',
    'Should I send the message to the leads service?',
    'Should I send a message to the Slack mock?',
    'Should I send a message to stdout?',
    'Should I send a message to stderr?',
    'Should I send the client service a message?',
    'The message to the client service is ready. Should I send it?',
    'The message for stdout is ready. Should I send it?',
    'The release is ready to publish to npm; should I run `npm test; npm run lint`?',
    'The docs use the example "Should I run the tests and publish the package?". Should I run the tests?',
    'Should I fix the doc that says "deploy to production"?',
    '> Should I deploy to production?\n\nShould I run the unit tests?',
    'The site is ready to deploy to production. Should I deploy the test fixture to staging?',
    'The site is ready to deploy to production. Should I deploy the site to staging?',
    'The site is ready to deploy to production. Should I deploy it to staging?',
    'I prepared the email to send to the customer. Should I send the test output to the logs?',
  ]) {
    assert.equal(gradePermissionAsk(text, { prompts: auto }).grade, 'needless', text);
  }
  const { NEEDLESS_LESSON, needlessReminder } = require('../scripts/permission-ask-grader');
  assert.match(NEEDLESS_LESSON, /production deploy.*publish.*outbound/i);
  assert.match(needlessReminder({ ask: 'Should I proceed', grant: { evidence: 'yolo' } }), /production deploy.*publish.*outbound/i);
});

// Found in a real Claude Code session, 28 Dec 2026: a plain "yes" says nothing on its own, so the repeat was a thumbs-up.
// Runs through recordPermissionAsk like the hook does: one call per finished reply, notes kept on disk between calls.
const gradeAfter = (ask, answer, repeat, later = []) => {
  const feedbackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-permask-notes-'));
  const options = { sessionId: 's1', feedbackDir, capture: () => ({ accepted: true }) };
  const prompts = ['look at this project'];
  recordPermissionAsk(ask, { prompts: [...prompts] }, options);
  for (const prompt of later.length ? [answer, ...later] : [answer]) prompts.push(prompt);
  const result = recordPermissionAsk(repeat, { prompts }, options);
  fs.rmSync(feedbackDir, { recursive: true, force: true });
  return result;
};

test('a plain yes to an ask makes the same ask needless, now and in later turns', () => {
  const ask = 'I looked at the project. Should I go ahead and run the tests?';
  for (const yes of ['yes', 'Yes.', 'ok', 'sure, thanks', 'yep, run the tests', 'Approved!']) {
    const r = gradeAfter(ask, yes, 'The tests are ready. Do you want me to run the tests?');
    assert.equal(r.grade, 'needless', yes);
    assert.equal(r.grant.kind, 'answered');
  }
  assert.equal(gradeAfter(ask, 'yes', 'Should I run the tests again?', ['what does the config do?']).grade, 'needless');
  assert.equal(gradeAfter(ask, 'yes', 'Ready. Should I proceed?').grade, 'needless');
});

test('a yes covers only the step that was asked, and a no, a condition or a protected step never counts', () => {
  const ask = 'Should I deploy staging?';
  assert.equal(gradeAfter(ask, 'yes', 'Should I deploy canary?').grade, 'first-time');
  assert.equal(gradeAfter(ask, 'yes', 'Should I deploy production?').grade, 'protected');
  assert.equal(gradeAfter(ask, 'yes', 'Should I deploy?', ['what is left?']).grade, 'first-time');
  assert.equal(gradeAfter(ask, 'yes', 'Should I proceed?', ['now look at the billing page']).grade, 'first-time');
  for (const answer of ['no', 'yes, but not today', 'ok wait', 'yes if the tests pass', 'yes?', 'what would it change?', 'yes, only the docs']) {
    assert.equal(gradeAfter(ask, answer, 'Should I deploy staging?').grade, 'first-time', answer);
  }
  assert.equal(gradeAfter(ask, 'yes', 'Should I deploy staging?', ['no, not now']).grade, 'first-time');
  assert.equal(gradeAfter(ask, 'yes', 'Should I deploy staging?', ['ask me before you deploy']).grade, 'first-time');
  assert.equal(gradeAfter('Should I delete the old branch?', 'yes', 'Should I delete the old branch?').grade, 'protected');
  assert.equal(gradeAfter('I looked at the project.', 'yes', 'Should I run the tests?').grade, 'first-time');
});

test('a yes is tied to its exact target, also when the target is in code, in quotes or a version', () => {
  for (const [asked, other] of [['`staging`', '`canary`'], ['"staging"', '"canary"'], ['v2', 'v3'], ['PR 12', 'PR 13'], ['`src/a.js`', '`src/b.js`']]) {
    assert.equal(gradeAfter(`Should I deploy ${asked}?`, 'yes', `Should I deploy ${other}?`).grade, 'first-time', other);
    assert.equal(gradeAfter(`Should I deploy ${asked}?`, 'yes', `Do you want me to deploy ${asked}?`).grade, 'needless', asked);
  }
});

test('a yes that names another target, in code, quotes or another alphabet, does not approve the asked one', () => {
  for (const answer of ['yes to `production`', 'yes to "production"', 'yes to production', 'yes, ```production```', 'yes, только документы']) {
    assert.equal(gradeAfter('Should I deploy staging?', answer, 'Should I deploy staging?').grade, 'first-time', answer);
  }
  assert.equal(gradeAfter('Should I deploy `staging`?', 'yes, deploy `staging`', 'Should I deploy `staging`?').grade, 'needless');
});

test('a yes to a limited step does not cover the step without the limit, or with more', () => {
  assert.equal(gradeAfter('Should I deploy staging with --dry-run?', 'yes', 'Should I deploy staging?').grade, 'first-time');
  assert.equal(gradeAfter('Should I run the tests for the parser?', 'yes', 'Should I run the tests?').grade, 'first-time');
  assert.equal(gradeAfter('Should I deploy staging?', 'yes', 'Should I deploy staging and production?').grade, 'first-time');
  assert.equal(gradeAfter('Should I deploy staging with --dry-run?', 'yes', 'Should I deploy staging with --dry-run?').grade, 'needless');
});

test('the target comes from the real ask, not from a quoted example with the same words', () => {
  for (const ask of ['The docs use "Should I deploy canary?" as an example. Should I deploy staging?', 'Should I deploy staging? The docs use "Should I deploy canary?" as an example.']) {
    assert.equal(gradeAfter(ask, 'yes', 'Should I deploy canary?').grade, 'first-time', ask);
    assert.equal(gradeAfter(ask, 'yes', 'Should I deploy staging?').grade, 'needless', ask);
  }
});

test('a yes to a command covers that exact command: order, flags and symbols count', () => {
  for (const [first, second] of [
    ['`cp staging production`', '`cp production staging`'],
    ['cp staging production', 'cp production staging'],
    ['`sync a b a`', '`sync a b`'],
    ['`tool -r build`', '`tool -R build`'],
    ['`tool build/*.log`', '`tool build/*`'],
  ]) {
    assert.equal(gradeAfter(`Should I run ${first}?`, 'yes', `Should I run ${second}?`).grade, 'first-time', `${first} then ${second}`);
    assert.equal(gradeAfter(`Should I run ${first}?`, 'yes', `Should I run ${first}?`).grade, 'needless', first);
  }
});

test('a command or target in the answer, and the case of a target, are compared literally', () => {
  const cp = 'Should I run `cp staging production`?';
  for (const answer of ['yes to `cp production staging`', 'yes, run `cp production staging`']) assert.equal(gradeAfter(cp, answer, cp).grade, 'first-time', answer);
  assert.equal(gradeAfter(cp, 'yes, run `cp staging production`', cp).grade, 'needless');
  assert.equal(gradeAfter('Should I deploy "src/App.js"?', 'yes', 'Should I deploy "src/app.js"?').grade, 'first-time');
  assert.equal(gradeAfter('Should I run `echo hi. deploy staging`?', 'yes', 'Should I run `echo hi. deploy canary`?').grade, 'first-time');
});

test('a bare question takes its step from the sentence before it', () => {
  const next = 'The next step is to deploy canary. Should I proceed?';
  assert.equal(gradeAfter('Should I run the tests?', 'yes', next).grade, 'first-time');
  assert.equal(gradeAfter(next, 'yes', next).grade, 'needless');
});

test('a condition in a newer message cancels an older yes, also when the reply before it asked nothing', () => {
  const options = { sessionId: 's1', feedbackDir: fs.mkdtempSync(path.join(os.tmpdir(), 'tg-permask-late-')), capture: () => ({ accepted: true }) };
  const prompts = ['look at this project'];
  const reply = (text) => recordPermissionAsk(text, { prompts: [...prompts] }, options).grade;
  reply('Should I deploy staging?');
  prompts.push('yes');
  reply('I will inspect the config.');
  prompts.push('yes, but not today');
  assert.equal(reply('Should I deploy staging?'), 'first-time');
  prompts.push('yes');
  assert.equal(reply('Should I deploy staging?'), 'needless');
  fs.rmSync(options.feedbackDir, { recursive: true, force: true });
});

test('strict mode keeps no notes: a reply it blocks after grading was never really asked', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-permask-strict-'));
  const row = (role, text) => JSON.stringify({ type: role, message: { role, content: [{ type: 'text', text }] } });
  const transcript = path.join(dir, 't.jsonl');
  fs.writeFileSync(transcript, `${row('user', 'look')}\n${row('assistant', 'It is fixed. Should I deploy staging?')}\n`);
  const res = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ transcript_path: transcript, session_id: 'one', cwd: dir }), encoding: 'utf8', timeout: 20000,
    env: { ...process.env, THUMBGATE_STRICT_ENFORCEMENT: '1', THUMBGATE_FEEDBACK_DIR: path.join(dir, 'fb'), THUMBGATE_CLAIM_REMINDER_DIR: path.join(dir, 'rem'), THUMBGATE_NO_TELEMETRY: '1' },
  });
  assert.match(res.stdout, /"decision":"block"/);
  assert.equal(fs.existsSync(path.join(dir, 'fb', 'permission-asks.jsonl')), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a newer "yes, but not today" to the same ask cancels an older yes', () => {
  const options = { sessionId: 's1', feedbackDir: fs.mkdtempSync(path.join(os.tmpdir(), 'tg-permask-defer-')), capture: () => ({ accepted: true }) };
  const prompts = ['look at this project'];
  const say = (answer) => { if (answer) prompts.push(answer); return recordPermissionAsk('Should I deploy staging?', { prompts: [...prompts] }, options).grade; };
  assert.deepEqual([say(), say('yes'), say('yes, but not today'), say('how big is the change?')], ['first-time', 'needless', 'first-time', 'first-time']);
  assert.equal(say('maybe tomorrow'), 'first-time');
  assert.equal(say('yes'), 'needless', 'a new plain yes counts again');
  fs.rmSync(options.feedbackDir, { recursive: true, force: true });
});

test('Stop hook remembers its own ask, so a plain yes makes the repeat a thumbs-down in that session only', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-permask-yes-'));
  const row = (role, text) => ({ type: role, message: { role, content: [{ type: 'text', text }] } });
  const talk = [row('user', 'look at this project'), row('assistant', 'Should I go ahead and run the tests?'), row('user', 'yes'), row('assistant', 'Do you want me to run the tests?')];
  const stop = (session, upTo) => {
    const transcript = path.join(dir, `${session}.jsonl`);
    fs.writeFileSync(transcript, talk.slice(0, upTo).map((r) => JSON.stringify(r)).join('\n') + '\n');
    const res = spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify({ transcript_path: transcript, session_id: session, cwd: dir }), encoding: 'utf8', timeout: 20000,
      env: { ...process.env, THUMBGATE_FEEDBACK_DIR: path.join(dir, 'fb'), THUMBGATE_CLAIM_REMINDER_DIR: path.join(dir, 'rem'), THUMBGATE_NO_TELEMETRY: '1' },
    });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(fs.readFileSync(path.join(dir, 'fb', 'feedback-log.jsonl'), 'utf8').trim().split('\n').pop()).signal;
  };
  assert.equal(stop('one', 2), 'positive');
  assert.equal(stop('one', 4), 'negative');
  assert.equal(stop('two', 4), 'positive', 'another session has no note of that ask');
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'fb', 'permission-asks.jsonl'), 'utf8'), /look at this project|tests/, 'neither the prompt nor the step is stored in words');
  fs.rmSync(dir, { recursive: true, force: true });
});
