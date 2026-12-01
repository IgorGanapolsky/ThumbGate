'use strict';

/**
 * social-post-check.js
 *
 * Warn-only content check for public social posts (LinkedIn, X, Bluesky, Threads, Mastodon, Zernio and
 * similar publish tools): a post with no hashtag or no link gets a warning before it goes out. It never
 * blocks (Dec 1 2026 spec: only catastrophic commands and secrets hard-block). It runs inside gate-check,
 * so it fires wherever gate-check runs: the Mac, Claude Code cloud sessions and Cursor cloud agents.
 *
 * Opt out with THUMBGATE_SOCIAL_POST_CHECK=0.
 */

const GATE = 'social-post-missing-tags-or-link';

// Tool names that publish a public post. Drafts, schedules-read, analytics and deletes are left out.
const SOCIAL_RE = /(?:linkedin|twitter|tweet|\bx[_-]post|bluesky|bsky|threads|mastodon|zernio|social[_-]?post|manage_social_posts|publish[_-]?post|create[_-]?post|share[_-]?post)/i;
const NOT_A_PUBLISH_RE = /(?:read|list|get|search|fetch|analytics|stats|delete|remove|draft|history|channels)(?:$|[_-])/i;
const TEXT_KEYS = ['text', 'content', 'body', 'message', 'post', 'commentary', 'caption', 'status'];
const HASHTAG_RE = /(?:^|[\s(])#[A-Za-z][\w-]{1,}/;
const LINK_RE = /\bhttps?:\/\/\S+|\b[a-z0-9-]+\.(?:ai|com|io|dev|app|org|net)(?:\/\S*)?\b/i;

function baseName(toolName) {
  const parts = String(toolName || '').split('__');
  return parts[parts.length - 1] || '';
}

function isSocialPublishTool(toolName) {
  const full = String(toolName || '');
  if (!SOCIAL_RE.test(full)) return false;
  const base = baseName(full);
  if (NOT_A_PUBLISH_RE.test(base)) return false;
  return true;
}

function collectText(value, depth = 0) {
  if (depth > 3 || value == null) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map((item) => collectText(item, depth + 1)).join('\n');
  if (typeof value === 'object') {
    const parts = [];
    for (const key of TEXT_KEYS) if (key in value) parts.push(collectText(value[key], depth + 1));
    for (const nested of ['posts', 'post_data', 'data', 'payload']) if (value[nested] && typeof value[nested] === 'object') parts.push(collectText(value[nested], depth + 1));
    return parts.filter(Boolean).join('\n');
  }
  return '';
}

/**
 * @param {{tool_name?: string, toolName?: string, tool_input?: object, toolInput?: object}} input
 * @returns {null | {decision: 'warn', gate: string, severity: string, message: string, missing: string[]}}
 */
function evaluateSocialPostContent(input = {}, env = process.env) {
  if (String(env.THUMBGATE_SOCIAL_POST_CHECK || '').trim() === '0') return null;
  const toolName = input.tool_name || input.toolName || '';
  if (!isSocialPublishTool(toolName)) return null;
  const toolInput = input.tool_input || input.toolInput || {};
  // An explicit "action" field that is not a publish (manage_social_posts {action: "list"}) is not a post.
  const action = String(toolInput.action || toolInput.operation || '').toLowerCase();
  if (action && !/(?:create|publish|post|send|share|schedule)/.test(action)) return null;
  const text = collectText(toolInput).trim();
  if (!text) return null;
  const missing = [];
  if (!HASHTAG_RE.test(text)) missing.push('hashtags');
  if (!LINK_RE.test(text)) missing.push('a link');
  if (!missing.length) return null;
  return {
    decision: 'warn',
    gate: GATE,
    severity: 'low',
    missing,
    message: `This public post is missing ${missing.join(' and ')}. Add ${missing.length > 1 ? 'two or three hashtags and a link (thumbgate.ai with utm tags)' : missing[0] === 'hashtags' ? 'two or three hashtags' : 'a link (thumbgate.ai with utm tags)'} before it goes out. Warn-only: the post is not blocked.`,
  };
}

module.exports = { GATE, evaluateSocialPostContent, isSocialPublishTool, collectText };
