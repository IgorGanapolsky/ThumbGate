'use strict';

// Field report, 9 Dec 2026: a thumb captured through the MCP tool was stored as "automated" while thumbs an agent
// captured through the command line were stored as the person's, so the person's thumb count was off both ways. Every
// surface now stores the same two fields: reviewOrigin and actor.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { actorForMcp, actorForShell, thumbGiver } = require('../scripts/feedback-actor');

test('an MCP call from an agent is stored as the agent, with an identity', () => {
  const who = actorForMcp({ reviewOrigin: 'automated', args: { sessionId: 'sess-1' }, env: {} });
  assert.equal(who.actor, 'agent');
  assert.equal(thumbGiver({ reviewOrigin: 'automated', ...who }), 'agent');
});

test('the prompt hook tag (already turned into origin human) is the person', () => {
  assert.deepEqual(actorForMcp({ reviewOrigin: 'human', args: {}, env: {} }), { actor: 'human' });
});

test('imported rows carry no giver; older rows without an actor fall back to their origin', () => {
  assert.deepEqual(actorForMcp({ reviewOrigin: 'imported' }), {});
  assert.equal(thumbGiver({ reviewOrigin: 'human' }), 'human');
  assert.equal(thumbGiver({ reviewOrigin: 'automated' }), 'agent');
  assert.equal(thumbGiver({ reviewOrigin: 'imported' }), 'imported');
  assert.equal(thumbGiver({}), 'unverified');
  assert.equal(thumbGiver({ reviewOrigin: 'human', actor: 'agent' }), 'agent');
});

test('the CLI and the MCP tool label the same agent the same way', () => {
  const cli = actorForShell({ env: { CLAUDE_CODE_SESSION_ID: 'sess-2' }, stdin: { isTTY: false }, stdout: { isTTY: false } });
  const mcp = actorForMcp({ reviewOrigin: 'automated', args: {}, env: { CLAUDE_CODE_SESSION_ID: 'sess-2' } });
  assert.equal(cli.actor, 'agent');
  assert.equal(mcp.actor, 'agent');
  assert.deepEqual(Object.keys(cli).sort(), Object.keys(mcp).sort());
});

test('through the real MCP tool, an agent thumb lands as automated + agent and a hook-tagged thumb as human + human', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'giver-'));
  process.env.THUMBGATE_FEEDBACK_DIR = dir;
  process.env.THUMBGATE_NO_TELEMETRY = '1';
  try {
    const { callTool } = require('../adapters/mcp/server-stdio');
    await callTool('capture_feedback', { signal: 'down', context: 'agent says: the deploy was claimed live unchecked', whatWentWrong: 'claimed live without a check', whatToChange: 'curl the health endpoint first', sessionId: 'sess-77' });
    await callTool('capture_feedback', { signal: 'down', context: 'typed by the person in their prompt', whatWentWrong: 'ran the migration on production', whatToChange: 'use a dry run first', reviewOrigin: 'human', tags: ['user-prompt-thumbs'], sessionId: 'sess-78', replyId: 'msg_78' });
    const rows = fs.readFileSync(path.join(dir, 'feedback-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const agent = rows.find((r) => /deploy was claimed live/.test(r.context));
    const person = rows.find((r) => /typed by the person/.test(r.context));
    assert.deepEqual([agent.reviewOrigin, agent.actor, thumbGiver(agent)], ['automated', 'agent', 'agent']);
    assert.deepEqual([person.reviewOrigin, person.actor, thumbGiver(person)], ['agent_relayed', 'relayed', 'relayed']);
    assert.equal(agent.sessionId, 'sess-77');
    assert.equal(person.replyId, 'msg_78');
  } finally { delete process.env.THUMBGATE_FEEDBACK_DIR; }
});

test('an unrelated agent correction right after the person\'s thumb is stored, not dropped as a duplicate', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'giver-dupe-'));
  process.env.THUMBGATE_FEEDBACK_DIR = dir;
  process.env.THUMBGATE_NO_TELEMETRY = '1';
  try {
    const { callTool } = require('../adapters/mcp/server-stdio');
    await callTool('capture_feedback', { signal: 'down', context: 'ran the migration against the wrong database', whatWentWrong: 'wrong database', whatToChange: 'confirm the target first', reviewOrigin: 'human', tags: ['user-prompt-thumbs'], sessionId: 'sess-A', replyId: 'msg_A' });
    const second = await callTool('capture_feedback', { signal: 'down', context: 'claimed the deploy was live without checking production', whatWentWrong: 'unchecked deploy claim', whatToChange: 'curl the health endpoint first', sessionId: 'sess-B', replyId: 'msg_B' });
    assert.doesNotMatch(JSON.stringify(second), /not counted twice/);
    const rows = fs.readFileSync(path.join(dir, 'feedback-log.jsonl'), 'utf8').trim().split('\n').filter(Boolean);
    assert.equal(rows.length, 2);
  } finally { delete process.env.THUMBGATE_FEEDBACK_DIR; }
});
