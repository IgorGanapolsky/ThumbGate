'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { withDataScope } = require('../scripts/feedback-scope');
const { callTool, handleRequest } = require('../adapters/mcp/server-stdio');
const { scoreFeedbackReward } = require('../scripts/feedback-quality');

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('initialize asks the agent to look up lessons before the first action', async () => {
  const result = await handleRequest({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.match(result.instructions, /Before the first action of a task, call `retrieve_lessons` once with the task/);
  assert.match(result.instructions, /Save feedback only when the person gives it/);
  assert.doesNotMatch(result.instructions, /only for the specific operation the user requests/);
});

test('recall returns the saved lesson advice and never a raw fb_ id', async () => {
  const dir = tempDir('tg-recall-lesson-');
  const prev = process.env.THUMBGATE_FEEDBACK_DIR;
  process.env.THUMBGATE_FEEDBACK_DIR = dir;
  try {
    await withDataScope({ kind: 'tenant', tenantId: 'recall', feedbackDir: dir }, async () => {
      await callTool('capture_feedback', {
        signal: 'down',
        context: 'Report claimed tests passed without running them',
        whatWentWrong: 'Said verified without running the script',
        whatToChange: 'Verify by script and say what was not changed',
      });
      await new Promise((resolve) => setTimeout(resolve, 600));
      const recall = await callTool('recall', { query: 'write a report and verify by script' });
      const text = recall.content.map((part) => part.text || '').join('\n');
      assert.match(text, /Verify by script and say what was not changed/);
      assert.match(text, /Said verified without running the script/);
      assert.doesNotMatch(text, /fb_/);
      assert.doesNotMatch(text, /feedback_(positive|negative)_/);
      const miss = await callTool('recall', { query: 'find a bread recipe' });
      assert.match(miss.content[0].text, /No saved lessons match this task/);
    });
  } finally {
    if (prev === undefined) delete process.env.THUMBGATE_FEEDBACK_DIR;
    else process.env.THUMBGATE_FEEDBACK_DIR = prev;
  }
});

test('recall returns a new lesson that its own raw copy used to crowd out', async () => {
  const dir = tempDir('tg-recall-raw-');
  const contextfs = require('../scripts/contextfs');
  await withDataScope({ kind: 'tenant', tenantId: 'recallraw', feedbackDir: dir }, async () => {
    const add = (id, wrong, avoid, tag, context = wrong) => contextfs.registerFeedback(
      { id, signal: 'negative', context, whatWentWrong: wrong, whatToChange: avoid, tags: [tag] },
      { category: 'error', title: `MISTAKE: ${wrong}`, content: `What went wrong: ${wrong}\nHow to avoid: ${avoid}`, tags: [tag], sourceFeedbackId: id },
    );
    // The raw copy carries the context sentence, so it outranked the lesson for its theme's one slot.
    add('a', 'Suggested a birthday field on a bakery website signup form.', 'Keep bakery signup forms to name and email.', 'signup-form',
      'The signup form plan for a small bakery website suggested an optional birthday field.');
    const words = ['plan', 'small', 'website', 'form', 'signup'];
    for (const theme of ['access', 'release', 'voice', 'email']) {
      words.forEach((word, i) => add(`${theme}${i}`, `Missed the ${word} step during ${theme} work ${i}.`,
        `Check the ${words[(i + 1) % 5]} and the ${words[(i + 2) % 5]} first.`, theme));
    }
    const recall = await callTool('recall', { query: 'signup form plan for a small bakery website', limit: 3 });
    assert.match(recall.content[0].text, /Keep bakery signup forms to name and email/);
  });
});

test('hosted connector thumbs are counted as passed on by Claude, including a call that names a direct origin', async () => {
  const dir = tempDir('tg-relayed-');
  await withDataScope({ kind: 'tenant', tenantId: 'relay', feedbackDir: dir }, async () => {
    const up = await callTool('capture_feedback', { signal: 'up', context: 'Checked the deploy', whatWorked: 'Verified the result by script' });
    const down = await callTool('capture_feedback', {
      signal: 'down',
      context: 'Skipped the check',
      whatWentWrong: 'Said done without a check',
      whatToChange: 'Run the check first',
      reviewOrigin: 'human',
      tags: ['user-prompt-thumbs'],
    });
    const upEvent = JSON.parse(up.content[0].text).feedbackEvent;
    const downEvent = JSON.parse(down.content[0].text).feedbackEvent;
    assert.equal(upEvent.reviewOrigin, 'agent_relayed');
    assert.equal(downEvent.reviewOrigin, 'agent_relayed');
    assert.notEqual(downEvent.reviewOrigin, 'human');
    const stats = await callTool('feedback_stats', {});
    assert.match(stats.content[0].text, /2 thumbs: 0 direct, 2 passed on by Claude/);
    assert.equal(stats.structuredContent.total, 2);
    assert.equal(stats.structuredContent.origin.relayed, 2);
    const summary = await callTool('feedback_summary', {});
    assert.match(summary.content[0].text, /0 direct, 2 passed on by Claude/);
    assert.doesNotMatch(summary.content[0].text, /No feedback recorded yet/);
  });
});

test('a local MCP call that names a direct human origin is stored as passed on by the agent', async () => {
  const dir = tempDir('tg-local-relay-');
  const prev = process.env.THUMBGATE_FEEDBACK_DIR;
  process.env.THUMBGATE_FEEDBACK_DIR = dir;
  try {
    const result = await callTool('capture_feedback', {
      signal: 'up',
      context: 'Named a direct origin from an agent call',
      whatWorked: 'Verified the output before saying it was done',
      reviewOrigin: 'human',
      tags: ['user-prompt-thumbs'],
    });
    const event = JSON.parse(result.content[0].text).feedbackEvent;
    assert.equal(event.reviewOrigin, 'agent_relayed');
    assert.equal(event.actor, 'relayed');
  } finally {
    if (prev === undefined) delete process.env.THUMBGATE_FEEDBACK_DIR;
    else process.env.THUMBGATE_FEEDBACK_DIR = prev;
  }
});

test('a thumbs up is not failed for missing future-tense action words', () => {
  const scored = scoreFeedbackReward({
    signal: 'up',
    context: 'Verified the result by script and stated what was not changed',
    whatWorked: 'Verified the result by script and stated what was not changed',
  });
  const actionable = scored && scored.criteria && scored.criteria.actionable;
  if (actionable) assert.notEqual(actionable.pass, false);
  else assert.ok(!/failed: actionable/i.test(JSON.stringify(scored || {})));
});

test('an optional project name files a hosted lesson under that project', async () => {
  const dir = tempDir('tg-project-');
  await withDataScope({ kind: 'tenant', tenantId: 'proj', feedbackDir: dir }, async () => {
    const saved = await callTool('capture_feedback', {
      signal: 'up',
      context: 'Wristcrew deploy checked',
      whatWorked: 'Verified the result by script',
      project: 'Wristcrew',
    });
    const event = JSON.parse(saved.content[0].text).feedbackEvent;
    assert.equal(event.projectName, 'Wristcrew');
    assert.notEqual(event.projectKey, 'unassigned');
  });
});
