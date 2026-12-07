// Slack 👍/👎 on an agent message -> ThumbGate feedback.
// Slack's feedback_buttons block (inside a context_actions block) only posts a block_actions interaction to the
// app's Interactivity Request URL. This function verifies Slack's signature, records the click through the
// ThumbGate capture API, and on a 👎 answers with an ephemeral one-tap reason picker.
// Needs SLACK_SIGNING_SECRET and THUMBGATE_CAPTURE_KEY (a capture-only key, never the admin key); without them it answers "not configured" and stores nothing.
import { createHmac, timingSafeEqual } from 'node:crypto';

const ACTION_ID = 'thumbgate_feedback';
const REASON_ACTION_ID = 'thumbgate_reason';
const POSITIVE = 'thumbgate:up';
const NEGATIVE = 'thumbgate:down';
const MAX_AGE_SECONDS = 300;
const REASONS = [
  ['wrong-action', 'Wrong action'],
  ['bad-output', 'Bad output'],
  ['ignored-instruction', 'Ignored my instruction'],
  ['unverified-claim', 'Claimed it without checking'],
  ['unsafe', 'Unsafe or destructive'],
  ['other', 'Something else'],
];

export function verifySlackSignature({ secret, timestamp, body, signature, now = Date.now() }) {
  if (!secret || !timestamp || !signature || typeof body !== 'string') return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(now / 1000 - ts) > MAX_AGE_SECONDS) return false;
  const expected = `v0=${createHmac('sha256', secret).update(`v0:${timestamp}:${body}`).digest('hex')}`;
  const a = Buffer.from(expected);
  const b = Buffer.from(String(signature));
  return a.length === b.length && timingSafeEqual(a, b);
}

// Each picker button has its own id (thumbgate_reason_<code>) so Slack keeps them distinct.
function isReasonAction(id) {
  return typeof id === 'string' && (id === REASON_ACTION_ID || id.startsWith(`${REASON_ACTION_ID}_`));
}

function messageText(payload) {
  return String((payload.message && payload.message.text) || '').replace(/\s+/g, ' ').trim().slice(0, 400);
}

function baseMetadata(payload) {
  return {
    source: 'slack',
    channel: payload.channel && payload.channel.id ? String(payload.channel.id) : null,
    messageTs: payload.message && payload.message.ts ? String(payload.message.ts) : null,
    slackUser: payload.user && payload.user.id ? String(payload.user.id) : null,
  };
}

// Returns the capture request body for a click, or null when the click is not ours.
export function captureForAction(payload) {
  if (!payload || payload.type !== 'block_actions' || !Array.isArray(payload.actions)) return null;
  const action = payload.actions.find((a) => a && (a.action_id === ACTION_ID || isReasonAction(a.action_id)));
  if (!action) return null;
  if (isReasonAction(action.action_id)) {
    const [code, relatedFeedbackId] = String(action.value || '').split('|');
    if (!REASONS.some(([c]) => c === code)) return null;
    return {
      signal: 'down',
      reason: code,
      relatedFeedbackId: relatedFeedbackId || undefined,
      context: `Reason picked in Slack: ${REASONS.find(([c]) => c === code)[1]}`,
      tags: 'slack',
      metadata: baseMetadata(payload),
    };
  }
  const signal = action.value === POSITIVE ? 'up' : action.value === NEGATIVE ? 'down' : null;
  if (!signal) return null;
  const text = messageText(payload);
  return {
    signal,
    context: text ? `${signal === 'down' ? 'Thumbs-down' : 'Thumbs-up'} in Slack on the agent message: ${text}` : '',
    tags: 'slack',
    metadata: baseMetadata(payload),
  };
}

export function reasonPickerBlocks(feedbackId) {
  return [
    { type: 'section', text: { type: 'mrkdwn', text: 'Recorded. What went wrong? (optional, one tap)' } },
    {
      type: 'actions',
      elements: REASONS.map(([code, label]) => ({
        type: 'button',
        action_id: `${REASON_ACTION_ID}_${code}`.slice(0, 255),
        text: { type: 'plain_text', text: label },
        value: `${code}|${feedbackId || ''}`,
      })),
    },
  ];
}

async function postJson(url, body, headers = {}) {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  let json = null;
  try { json = await res.json(); } catch { /* non-JSON reply */ }
  return { ok: res.ok, status: res.status, json };
}

// Slack drops a click if the app does not answer within 3 seconds, and the capture call can take longer than that.
// So after the signature check the function answers 200 at once and finishes the capture (and the 👎 reason picker) in
// context.waitUntil, which keeps the function running after the response is sent.
async function recordClick(payload, key) {
  const capture = captureForAction(payload);
  if (!capture) return;
  const base = (process.env.THUMBGATE_API_URL || 'https://thumbgate.ai').replace(/\/$/, '');
  const result = await postJson(`${base}/v1/feedback/capture`, capture, { authorization: `Bearer ${key}` });
  if (!result.ok) {
    console.error(`slack-feedback: capture failed with ${result.status}`);
    return;
  }
  const feedbackId = result.json && (result.json.feedbackId || result.json.feedbackEvent?.id || result.json.id || null);
  if (capture.signal === 'down' && !capture.reason && payload.response_url) {
    await postJson(payload.response_url, { response_type: 'ephemeral', replace_original: false, blocks: reasonPickerBlocks(feedbackId) });
  }
}

export default async (req, context) => {
  if (req.method !== 'POST') return new Response('POST only', { status: 405 });
  const secret = process.env.SLACK_SIGNING_SECRET;
  const key = process.env.THUMBGATE_CAPTURE_KEY;
  if (!secret || !key) return new Response('slack feedback not configured', { status: 500 });
  const body = await req.text();
  if (!verifySlackSignature({ secret, timestamp: req.headers.get('x-slack-request-timestamp'), body, signature: req.headers.get('x-slack-signature') })) {
    return new Response('bad signature', { status: 401 });
  }
  let payload;
  try {
    payload = JSON.parse(new URLSearchParams(body).get('payload') || '');
  } catch {
    return new Response('bad payload', { status: 400 });
  }
  if (!captureForAction(payload)) return new Response('ignored', { status: 200 });
  const work = recordClick(payload, key).catch((err) => console.error(`slack-feedback: ${err && err.message}`));
  if (context && typeof context.waitUntil === 'function') context.waitUntil(work);
  else await work;
  return new Response('', { status: 200 });
};

export const config = { path: '/hooks/slack-feedback' };
