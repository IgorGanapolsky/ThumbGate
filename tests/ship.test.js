'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EXIT, branchNameFor, classifyPrState, normalizeAgentOwner, parseArgs, refreshedPrBody, slugify, withAgentOwner } = require('../scripts/ship');
const { loadPolicy, summarizeChecks } = require('../scripts/ship-policy');

const policy = loadPolicy();
const green = [{ name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }, { name: 'design-review', workflowName: 'Design review', status: 'COMPLETED', conclusion: 'SUCCESS' }];

test('branch names come from the commit subject without the conventional prefix', () => {
  assert.equal(slugify('fix(site): serve /connectors, drop dead sitemap entry'), 'serve-connectors-drop-dead-sitemap-entry');
  assert.equal(slugify('!!!'), 'change');
  assert.equal(branchNameFor('feat: add X', new Date('2026-11-24T10:00:00Z')), 'ship/add-x-20261124');
  assert.ok(policy.autoMerge.allowedBranchPrefixes.includes('ship/'), 'ship/ branches must be routine');
});

test('classifyPrState maps PR state to exit codes', () => {
  assert.equal(classifyPrState({ state: 'MERGED', mergeCommit: { oid: 'abc' } }, policy).code, EXIT.merged);
  assert.equal(classifyPrState({ state: 'CLOSED' }, policy).code, EXIT.red);
  assert.equal(classifyPrState({ state: 'OPEN', labels: [{ name: 'needs-igor' }], statusCheckRollup: green }, policy).code, EXIT.human);
  assert.equal(classifyPrState({ state: 'OPEN', labels: ['do-not-merge'] }, policy).code, EXIT.human);
  assert.equal(classifyPrState({ state: 'OPEN', labels: ['igor-review'], statusCheckRollup: green }, policy).code, EXIT.human);
  assert.equal(classifyPrState({ state: 'OPEN', mergeStateStatus: 'DIRTY' }, policy).code, EXIT.conflict);
  const red = classifyPrState({ state: 'OPEN', statusCheckRollup: [{ name: 'test', status: 'COMPLETED', conclusion: 'FAILURE' }] }, policy);
  assert.equal(red.code, EXIT.red);
  assert.deepEqual(red.failing, ['test']);
  assert.equal(classifyPrState({ state: 'OPEN', labels: ['needs-fix'], statusCheckRollup: green }, policy).code, EXIT.red);
  assert.equal(classifyPrState({ state: 'OPEN', statusCheckRollup: [{ name: 'test', status: 'IN_PROGRESS' }] }, policy).done, false);
  assert.equal(classifyPrState({ state: 'OPEN', statusCheckRollup: green }, policy).done, false, 'green but unmerged keeps waiting');
  // A fresh push has no checks yet: a stale needs-fix label must not end the wait.
  assert.equal(classifyPrState({ state: 'OPEN', labels: ['needs-fix'], statusCheckRollup: [] }, policy).done, false);
});

test('generated labels preserve checks, review obligations and explicit holds', () => {
  const failed = { name: 'Entire Gates', status: 'COMPLETED', conclusion: 'FAILURE', startedAt: '2026-12-15T00:00:00Z' };
  const view = { state: 'OPEN', labels: [{ name: 'needs-igor' }], statusCheckRollup: green };
  const check = patch => classifyPrState({ ...view, ...patch }, policy);
  assert.equal(check({ mergeStateStatus: 'DIRTY' }).code, EXIT.conflict);
  assert.equal(check({ reviewDecision: 'CHANGES_REQUESTED' }).code, EXIT.red);
  assert.equal(check({ labels: ['needs-igor', 'needs-fix'] }).code, EXIT.red);
  for (const label of ['do-not-merge', 'igor-review']) {
    assert.equal(check({ labels: [label, 'needs-igor'], mergeStateStatus: 'DIRTY' }).code, EXIT.human);
  }
  for (const patch of [{}, { labels: [], reviewDecision: 'REVIEW_REQUIRED' }]) {
    const result = check(patch);
    assert.equal(result.code, EXIT.human);
    assert.match(result.message, /PR owner/);
  }
  for (const name of ['Entire Gates', 'test']) {
    const result = check({ statusCheckRollup: [{ ...failed, name }], reviewDecision: 'REVIEW_REQUIRED' });
    assert.equal(result.code, EXIT.red);
    assert.deepEqual(result.failing, [name]);
  }
  for (const statusCheckRollup of [[], [{ name: 'test', status: 'IN_PROGRESS' }]]) {
    assert.equal(check({ statusCheckRollup }).done, false);
  }
});

test('a stale needs-rebase label waits for confirmation while failed checks stay visible', () => {
  const check = (mergeStateStatus, statusCheckRollup = green) => classifyPrState({
    state: 'OPEN', labels: ['needs-igor', 'needs-rebase'], reviewDecision: 'REVIEW_REQUIRED', mergeStateStatus, statusCheckRollup,
  }, policy);
  for (const unknown of [undefined, '', 'UNKNOWN']) {
    const { done, code } = check(unknown);
    assert.deepEqual([done, code], [false, undefined]);
  }
  assert.equal(check('DIRTY').code, EXIT.conflict);
  assert.equal(check('CLEAN').code, EXIT.human);
  assert.equal(check('UNKNOWN', [{ name: 'Entire Gates', status: 'COMPLETED', conclusion: 'FAILURE' }]).code, EXIT.red);
});

test('a new Entire run supersedes a failure before or after merge without changing merge policy', () => {
  const failed = { name: 'Entire Gates', status: 'COMPLETED', conclusion: 'FAILURE', startedAt: '2026-12-15T00:00:00Z' };
  const merged = { state: 'MERGED', url: 'https://github.com/example/sample/pull/7', headRefOid: 'a'.repeat(40), mergeCommit: { oid: 'b'.repeat(40) } };
  const result = classifyPrState({ ...merged, statusCheckRollup: [...green, failed] }, policy);
  assert.deepEqual([result.done, result.code, result.failing], [true, EXIT.red, ['Entire Gates']]);
  for (const detail of ['Merged', merged.url, merged.headRefOid, merged.mergeCommit.oid, 'Entire Gates', 'follow-up PR']) {
    assert.ok(result.message.includes(detail), detail);
  }
  const open = { state: 'OPEN', labels: ['needs-igor'] };
  for (const [view, code] of [[merged, EXIT.merged], [open, EXIT.human]]) {
    const retry = { name: failed.name, status: 'IN_PROGRESS', startedAt: '2026-12-15T00:01:00Z' };
    const check = () => classifyPrState({ ...view, statusCheckRollup: [...green, retry, failed] }, policy);
    assert.equal(check().done, false);
    Object.assign(retry, { status: 'COMPLETED', conclusion: 'SUCCESS' });
    assert.equal(check().code, code);
  }
  assert.equal(summarizeChecks([...green, failed], policy).state, 'green');
});

test('the owner validator and ship writer agree on aliases and unclaimed values', () => {
  assert.equal(normalizeAgentOwner('Release-Bot-2'), 'release-bot-2');
  for (const alias of [null, undefined, true, '', 'Unclaimed', 'agent-12345678', 'sk-x', 'xoxb-private']) {
    assert.equal(normalizeAgentOwner(alias), null);
    assert.equal(withAgentOwner('', { 'agent-owner': alias }, {}), 'Agent-Owner: unclaimed\n');
  }
});

test('new PR bodies get one owner line, preserving an existing custom owner and receipt', () => {
  const body = '## What Changed\n\n<!-- pr-receipt:start -->\nEvidence\n<!-- pr-receipt:end -->\n';
  const env = { THUMBGATE_PR_OWNER: 'release-bot', CODEX_THREAD_ID: 'private' };
  for (const argv of [['--agent-owner', 'Chief'], ['--agent-owner=chief']]) {
    const stamped = withAgentOwner(body, parseArgs(argv), env);
    assert.equal(stamped, body + '\nAgent-Owner: chief\n');
    assert.equal(withAgentOwner(stamped, {}, env), stamped);
  }
  assert.equal(withAgentOwner('Custom body', {}, env), 'Custom body\n\nAgent-Owner: release-bot\n');
  assert.equal(withAgentOwner('Agent-Owner: \nCustom body', {}, env), 'Agent-Owner: release-bot\nCustom body');
  const custom = 'Agent-Owner: custom-team\r\n\r\nCustom body';
  assert.equal(withAgentOwner(custom, {}, env), custom);
});

test('host detection publishes only a known agent alias and ambiguous or unsafe inputs stay unclaimed', () => {
  const owner = (env, argv = []) => withAgentOwner('Body', parseArgs(argv), env);
  assert.equal(owner({ CODEX_THREAD_ID: 'private-thread' }), 'Body\n\nAgent-Owner: codex\n');
  assert.equal(owner({ CLAUDECODE: '1' }), 'Body\n\nAgent-Owner: claude-code\n');
  assert.equal(owner({ GEMINI_CLI: 'true' }), 'Body\n\nAgent-Owner: gemini\n');
  const fallback = 'Body\n\nAgent-Owner: unclaimed\n';
  assert.equal(owner({ USER: 'private-user', HOSTNAME: 'private-host', CODEX_HOME: '/local/config' }), fallback);
  assert.equal(owner({ CLAUDECODE: '1', CODEX_THREAD_ID: 'private-thread' }), fallback);
  assert.equal(owner({}, ['--agent-owner']), fallback);
  for (const alias of ['name@example.test', '/home/private', 'agent-12345678', 'sk-private', 'a'.repeat(64), 'codex\nAgent-Owner: other']) {
    assert.equal(owner({ THUMBGATE_PR_OWNER: alias }), fallback);
    assert.equal(owner({}, ['--agent-owner', alias]), fallback);
  }
});

test('ghEnv promotes GH_PAT only when no token is set', () => {
  const { ghEnv } = require('../scripts/ship');
  assert.equal(ghEnv({ GH_PAT: 'p' }).GH_TOKEN, 'p');
  assert.equal(ghEnv({ GH_PAT: 'p', GH_TOKEN: 't' }).GH_TOKEN, 't');
  assert.equal(ghEnv({ GH_PAT: 'p', GITHUB_TOKEN: 'g' }).GH_TOKEN, undefined);
});

test('ship never force-pushes, never skips hooks, never opens drafts', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'ship.js'), 'utf8');
  const pushes = src.match(/\['push'[^\]]*\]/g) || [];
  assert.equal(pushes.length, 1);
  assert.doesNotMatch(pushes[0], /force|'-f'/);
  assert.doesNotMatch(src, new RegExp("'--no" + "-verify'"));
  assert.doesNotMatch(src, /'--draft'/);
  assert.doesNotMatch(src, /'--admin'/);
  assert.doesNotMatch(src, /'--remove-label'/, 'label churn would cancel the gate run');
});

test('a reused PR accepts an explicit owner without disturbing the author’s words or an existing owner', () => {
  const { wrapReceipt } = require('../scripts/pr-receipt');
  const args = parseArgs(['--agent-owner', 'Codex']);
  const refresh = body => refreshedPrBody(body, 'new', args, {});
  const owned = 'Draft\n\nAgent-Owner: codex\n';
  assert.equal(refresh('Draft'), owned);
  for (const body of [owned, 'Agent-Owner: Muse\nDraft', 'Agent-Owner: unclaimed\nAgent-Owner: Muse']) {
    assert.equal(refresh(body), body);
  }
  assert.equal(refreshedPrBody('Draft', 'new', {}, { CODEX_THREAD_ID: 'private' }), 'Draft');
  assert.equal(refreshedPrBody('Draft', 'new', { 'agent-owner': '/tmp/private' }, {}), 'Draft');
  for (const placeholder of ['unclaimed', '']) {
    const body = 'Agent-Owner: ' + placeholder + '\r\n' + wrapReceipt('old');
    const result = refreshedPrBody(body, 'new', {}, { THUMBGATE_PR_OWNER: 'Pally' });
    assert.equal(result, 'Agent-Owner: pally\r\n' + wrapReceipt('new'));
  }
});
