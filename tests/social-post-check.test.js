'use strict';
// Cursor's review (1 Dec 2026): "nothing stops a message without tags or links". Public social posts now get a
// warning (never a block) when they have no hashtags or no link, wherever gate-check runs.
const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluateSocialPostContent, isSocialPublishTool } = require('../scripts/social-post-check');

const post = (toolName, toolInput) => evaluateSocialPostContent({ tool_name: toolName, tool_input: toolInput }, {});

test('a social post with no hashtags and no link warns, never denies', () => {
  const r = post('mcp__HubSpot__manage_social_posts', { action: 'create', content: 'ThumbGate now runs in cloud agents.' });
  assert.equal(r.decision, 'warn');
  assert.deepEqual(r.missing, ['hashtags', 'a link']);
});

test('one missing piece is named on its own', () => {
  assert.deepEqual(post('linkedin_create_post', { text: 'Gates in the cloud https://thumbgate.ai' }).missing, ['hashtags']);
  assert.deepEqual(post('bluesky_post', { text: 'Gates in the cloud #ClaudeCode #AIagents' }).missing, ['a link']);
});

test('a complete post, a read, a draft and a chat message pass silently', () => {
  assert.equal(post('linkedin_create_post', { text: 'Gates in the cloud #ClaudeCode https://thumbgate.ai/learn' }), null);
  assert.equal(post('mcp__HubSpot__manage_social_posts', { action: 'list', content: 'plain' }), null);
  assert.equal(post('mcp__HubSpot__read_social_posts', { query: 'x', content: 'plain' }), null);
  assert.equal(isSocialPublishTool('mcp__Slack__slack_send_message'), false);
  assert.equal(isSocialPublishTool('mcp__hearthbot__post_message'), false);
});

test('THUMBGATE_SOCIAL_POST_CHECK=0 turns it off', () => {
  assert.equal(evaluateSocialPostContent({ tool_name: 'linkedin_create_post', tool_input: { text: 'plain' } }, { THUMBGATE_SOCIAL_POST_CHECK: '0' }), null);
});
