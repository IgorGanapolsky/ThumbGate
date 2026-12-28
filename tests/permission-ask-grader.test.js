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
  ]) {
    const res = gradePermissionAsk(text, { prompts: auto });
    assert.equal(res.grade, 'protected', text);
    assert.equal(res.protectedKind, 'outbound', text);
    assert.equal(gradePermissionAsk(text, { prompts: YOLO }).grade, 'protected', text);
  }
  assert.equal(gradePermissionAsk('Should I deploy production?', { prompts: ['Go ahead and deploy staging only.'] }).grade, 'protected');
  assert.equal(gradePermissionAsk('Should I send the email?', { prompts: ['Operate autonomously.', "Don't send the email; just draft it."] }).grade, 'protected');
  for (const text of [
    'Should I run the deployment?',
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
