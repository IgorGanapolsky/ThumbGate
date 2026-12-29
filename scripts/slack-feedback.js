#!/usr/bin/env node
'use strict';

/**
 * Slack 👍/👎 on agent messages -> ThumbGate feedback (building blocks).
 *
 * Slack's `feedback_buttons` element (inside a `context_actions` block) only renders two buttons and sends the
 * clicked button's `value` back as a `block_actions` interaction. Slack stores nothing: the app decides what to do
 * with it. These helpers cover the three app-side steps and nothing more:
 *   1. buildFeedbackBlock()     the Block Kit block to append under an agent message
 *   2. verifySlackSignature()   check the request really came from Slack (signing secret, 5-minute window)
 *   3. interactionToCapture()   turn the interaction payload into captureFeedback() params
 * The HTTP route that receives interactions is not part of this module.
 */

const crypto = require('crypto');

const ACTION_ID = 'thumbgate_feedback';
const POSITIVE_VALUE = 'thumbgate:up';
const NEGATIVE_VALUE = 'thumbgate:down';
const MAX_AGE_SECONDS = 300;

function buildFeedbackBlock({ blockId } = {}) {
  return {
    type: 'context_actions',
    ...(blockId ? { block_id: String(blockId).slice(0, 255) } : {}),
    elements: [{
      type: 'feedback_buttons',
      action_id: ACTION_ID,
      positive_button: { text: { type: 'plain_text', text: '👍' }, value: POSITIVE_VALUE, accessibility_label: 'Good: this helped' },
      negative_button: { text: { type: 'plain_text', text: '👎' }, value: NEGATIVE_VALUE, accessibility_label: 'Bad: this did not help' },
    }],
  };
}

function verifySlackSignature({ signingSecret, timestamp, rawBody, signature, now = Date.now() }) {
  if (!signingSecret || !timestamp || !signature || typeof rawBody !== 'string') return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(now / 1000 - ts) > MAX_AGE_SECONDS) return false;
  const expected = `v0=${crypto.createHmac('sha256', signingSecret).update(`v0:${timestamp}:${rawBody}`).digest('hex')}`;
  const a = Buffer.from(expected);
  const b = Buffer.from(String(signature));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Returns captureFeedback() params, or null when the payload is not a ThumbGate feedback click. */
function interactionToCapture(payload) {
  if (!payload || payload.type !== 'block_actions' || !Array.isArray(payload.actions)) return null;
  const action = payload.actions.find((a) => a && a.action_id === ACTION_ID);
  if (!action) return null;
  const signal = action.value === POSITIVE_VALUE ? 'up' : action.value === NEGATIVE_VALUE ? 'down' : null;
  if (!signal) return null;
  const message = payload.message || {};
  const text = String(message.text || '').replace(/\s+/g, ' ').trim().slice(0, 400);
  return {
    signal,
    context: text ? `${signal === 'down' ? 'Thumbs-down' : 'Thumbs-up'} in Slack on the agent message: ${text}` : '',
    tags: 'slack',
    ...require('./feedback-actor').originFor('slack-click'),
    metadata: {
      source: 'slack',
      channel: payload.channel && payload.channel.id ? String(payload.channel.id) : null,
      messageTs: message.ts ? String(message.ts) : null,
      slackUser: payload.user && payload.user.id ? String(payload.user.id) : null,
    },
  };
}

module.exports = { ACTION_ID, POSITIVE_VALUE, NEGATIVE_VALUE, buildFeedbackBlock, verifySlackSignature, interactionToCapture };
