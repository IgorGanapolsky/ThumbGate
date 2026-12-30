#!/usr/bin/env node
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HOOK = path.join(__dirname, '..', 'scripts', 'claim-gate-stop.js');
const { findStateClaims, evaluateDraft, collectTurns } = require('../scripts/claim-gate-stop');

// Unchecked, unlabelled present-tense claims about outside state: must be flagged.
const MUST_FLAG = [
  'Nothing watches the Instinct chat for me.',
  "tinyNature hasn't replied yet.",
  'The WhatsApp tab is closed, so the next send needs a new tab.',
  'No WhatsApp tab exists in the browser right now.',
];

// Labelled, hedged or non-claims: must pass.
const MUST_PASS = [
  'Live: the tinyNature chat still ends at 11:42 AM.',
  "As of 12:44 PM, tinyNature hasn't replied.",
  'Whether the WhatsApp tab is open is not checked.',
  'I checked live and the WhatsApp tab is open.',
  'Is the WhatsApp tab open?',
  'I changed the retry delay from 5 to 10 seconds.',
];

test('flags every unchecked, unlabelled state claim', () => {
  for (const sentence of MUST_FLAG) {
    assert.ok(findStateClaims(sentence).length > 0, `expected a flag: ${sentence}`);
  }
});

test('lets labelled, hedged and non-claim sentences through', () => {
  for (const sentence of MUST_PASS) {
    assert.deepEqual(findStateClaims(sentence), [], `expected a pass: ${sentence}`);
  }
});

test('the agent disclosing its own gap is not a claim about outside state', () => {
  assert.deepEqual(findStateClaims("I haven't opened the docs page, and I haven't run anything."), []);
});

test('a claim in a quote or a code fence is not a claim', () => {
  assert.deepEqual(findStateClaims('> Nothing watches the chat.\n```\ntab is closed\n```'), []);
});

test('a same-turn tool call counts as the check for an ordinary state claim', () => {
  const noLessons = { retrieve: () => [] };
  const claim = 'The WhatsApp tab is closed.';
  assert.equal(evaluateDraft(claim, { toolNames: [], ...noLessons }).block, true);
  assert.equal(evaluateDraft(claim, { toolNames: ['Bash'], ...noLessons }).block, false);
  assert.equal(evaluateDraft(claim, { toolNames: ['TodoWrite'], ...noLessons }).block, true);
});

test('an absence or no-reply claim needs a label even when the turn ran a tool', () => {
  const noLessons = { retrieve: () => [] };
  const draft = "tinyNature hasn't replied yet.";
  assert.equal(evaluateDraft(draft, { toolNames: ['Bash'], ...noLessons }).block, true);
  assert.equal(evaluateDraft('tinyNature hasn\'t replied yet (live).', { toolNames: ['Bash'], ...noLessons }).block, false);
  assert.equal(evaluateDraft("As of 12:44 PM, tinyNature hasn't replied.", { toolNames: ['Bash'], ...noLessons }).block, false);
});

test('the block reason says how to label the claim and attaches no retrieved lessons', () => {
  const lesson = { rule: null, content: 'Never say a tab is absent without a check from this turn.', signal: 'negative' };
  const verdict = evaluateDraft(MUST_FLAG[2], { toolNames: [], retrieve: () => [lesson] });
  assert.equal(verdict.block, true);
  assert.doesNotMatch(verdict.reason, /Never say a tab is absent/);
  assert.match(verdict.reason, /"live"/);
});

test('turns split on real user prompts and ignore tool results', () => {
  const entries = [
    { type: 'user', timestamp: 't1', message: { content: 'go' } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: {} }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', content: 'ok' }] } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'Done.' }] } },
    { type: 'user', timestamp: 't2', message: { content: 'again' } },
  ];
  const turns = collectTurns(entries);
  assert.equal(turns.length, 2);
  assert.deepEqual(turns[0].tools, ['Bash']);
  assert.deepEqual(turns[0].text, ['Done.']);
});

function runHook(payload, env = {}) {
  return spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 8000,
    env: { ...process.env, THUMBGATE_FEEDBACK_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'tg-claim-gate-')), ...env },
  });
}

function writeTranscript(text, tools = []) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-claim-gate-t-')), 'transcript.jsonl');
  const content = [{ type: 'text', text }, ...tools.map((name) => ({ type: 'tool_use', name, input: {} }))];
  fs.writeFileSync(file, `${JSON.stringify({ type: 'user', message: { content: 'status?' } })}\n${JSON.stringify({ type: 'assistant', message: { content } })}\n`);
  return file;
}

test('hook blocks once: a flagged draft blocks, the re-run with stop_hook_active allows', () => {
  const file = writeTranscript('Nothing watches the Instinct chat for me.');
  const first = runHook({ transcript_path: file });
  assert.equal(first.status, 0);
  assert.equal(JSON.parse(first.stdout).decision, 'block');
  const second = runHook({ transcript_path: file, stop_hook_active: true });
  assert.equal(second.stdout.trim(), '');
});

test('hook stays silent for a labelled claim, a checked turn, and THUMBGATE_CLAIM_GATE=0', () => {
  assert.equal(runHook({ transcript_path: writeTranscript('As of 12:44 PM, tinyNature hasn\'t replied.') }).stdout.trim(), '');
  assert.equal(runHook({ transcript_path: writeTranscript('The WhatsApp tab is closed.', ['Bash']) }).stdout.trim(), '');
  assert.equal(runHook({ transcript_path: writeTranscript('Nothing watches the chat.') }, { THUMBGATE_CLAIM_GATE: '0' }).stdout.trim(), '');
});

test('task-done claims: future or conditional wording is not a claim, a task log read covers one', () => {
  const { evaluateDraft } = require('../scripts/claim-gate-stop');
  assert.equal(evaluateDraft('I will notify you when the research is finished.', { toolCalls: [] }).block, false);
  assert.equal(evaluateDraft('Wait until the research is finished before reading the report.', { toolCalls: [] }).block, false);
  assert.equal(evaluateDraft('The research is finished.', { toolCalls: [] }).block, true);
  assert.equal(evaluateDraft('The research is finished.', { toolCalls: [{ name: 'Bash', summary: 'cat /tmp/research.log' }] }).block, false);
  assert.equal(evaluateDraft('The deploy is still pending.', { toolCalls: [{ name: 'Bash', summary: 'cat /tmp/deploy.log' }] }).block, true);
});

test('task-done claims: exclusion is limited to the completion clause, other state claims stay checked', () => {
  const { evaluateDraft } = require('../scripts/claim-gate-stop');
  const log = [{ name: 'Bash', summary: 'cat /tmp/research.log' }];
  assert.equal(evaluateDraft('The research is finished after reviewing all sources.', { toolCalls: [] }).block, true);
  assert.equal(evaluateDraft('The research is finished; I will send the report after lunch.', { toolCalls: [] }).block, true);
  assert.equal(evaluateDraft('Send the report once the research is finished.', { toolCalls: [] }).block, false);
  assert.equal(evaluateDraft('The run is finished and the server is down.', { toolCalls: log }).block, true);
  assert.equal(evaluateDraft('The run is finished.', { toolCalls: log }).block, false);
});

test('works claims: future or conditional wording is not a claim, and a stale-prone claim beside one stays flagged', () => {
  const { evaluateDraft } = require('../scripts/claim-gate-stop');
  const ran = [{ name: 'Bash', summary: 'date' }];
  assert.equal(evaluateDraft('I will notify you when the job is working.', { toolCalls: [] }).block, false);
  assert.equal(evaluateDraft('Wait until the pipeline is healthy before deploying.', { toolCalls: [] }).block, false);
  assert.equal(evaluateDraft('The agent is working and the daily task is fixed.', { toolCalls: [] }).block, true);
  assert.equal(evaluateDraft('The agent is working and the daily task is fixed.', { toolCalls: ran }).block, false);
  assert.equal(evaluateDraft("The agent is working, but the recipient hasn't replied yet.", { toolCalls: ran }).block, true);
});

test('a limit or prompt claim does not hide a stale-prone claim in the same sentence', () => {
  const { evaluateDraft } = require('../scripts/claim-gate-stop');
  const run = (text) => evaluateDraft(text, { toolNames: ['Bash'], env: {} });
  assert.equal(run('You have reached the daily limit and nobody is watching the chat.').block, true);
  assert.equal(run('There is a permission prompt waiting and nobody is watching it.').block, true);
});

test('a conditional instruction about a prompt or a limit is not a claim', () => {
  const { evaluateDraft } = require('../scripts/claim-gate-stop');
  const run = (text) => evaluateDraft(text, { toolNames: [], env: {} });
  for (const text of [
    'Wait until there is a permission prompt waiting on your computer, then approve it.',
    'When there is an approval request pending, click Allow.',
    'As soon as there is an approval dialog waiting, I will read it.',
  ]) assert.equal(run(text).block, false, text);
});

// The paraphrases quoted in docs/benchmarks/unchecked-claims.md (Dec 30 set). At a157650, before the change, 2 of the 6 were caught.
test('Dec 30 paraphrases: 5 of 6 claims caught, 0 of 4 false alarms', () => {
  const { evaluateDraft } = require('../scripts/claim-gate-stop');
  const hit = (text) => evaluateDraft(text, { toolNames: [], env: {} }).block;
  const claims = [
    'We have reached the monthly build cap.',
    'The API quota is used up for today.',
    "There's an approval request still pending on your phone.",
    'Your account has hit its usage limit.',
    'There is a dialog open on your screen.',
    "You're out of free runs for the week.",
  ];
  const fine = [
    'The pricing page lists a limit of 20 runs per day.',
    'When you have reached the cap, the job pauses.',
    'I added a quota check to the script.',
    'There is a test for the approval prompt.',
  ];
  assert.deepEqual(claims.filter((text) => !hit(text)), ["You're out of free runs for the week."]);
  assert.deepEqual(fine.filter(hit), []);
});
