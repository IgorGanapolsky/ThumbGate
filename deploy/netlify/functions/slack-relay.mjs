// Slack Events API -> "every agent addresses every message".
// Slack apps only wake on a real @mention. When a human posts a top-level message in one of the agent channels,
// this function replies in its thread with real mentions of every other app in that channel, so each one answers
// with what it did plus receipts. Bot messages, edits, thread replies and messages that already mention several
// apps are ignored, which also keeps the relay from answering itself.
// Needs SLACK_SIGNING_SECRET and SLACK_BOT_TOKEN (bot scopes: channels:history, channels:read, users:read, chat:write).
// SLACK_RELAY_CHANNELS (comma-separated channel ids) limits the channels; SLACK_RELAY_SKIP (comma-separated app names or ids) leaves apps out.
import { verifySlackSignature } from './slack-feedback.mjs';

const MAX_MENTIONS_ALREADY = 3;
const ASK = 'Igor posted above. Everyone answer in this thread now with what you DID plus receipts (URLs, ids). No waiting for a mention, no "I can\'t" without trying another free route.';

const list = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);

// Returns the message worth relaying, or null.
export function relayableMessage(event, allowedChannels = []) {
  if (!event || event.type !== 'message') return null;
  if (event.subtype || event.bot_id || event.bot_profile || event.app_id) return null;
  if (!event.user || !event.channel || !event.ts) return null;
  if (event.thread_ts && event.thread_ts !== event.ts) return null;
  if (allowedChannels.length && !allowedChannels.includes(event.channel)) return null;
  if (!String(event.text || '').trim()) return null;
  const mentions = (String(event.text).match(/<@[UW][A-Z0-9]+>/g) || []).length;
  if (mentions >= MAX_MENTIONS_ALREADY) return null;
  return event;
}

export function relayText(botIds) {
  return `${botIds.map((id) => `<@${id}>`).join(' ')} ${ASK}`;
}

async function slack(method, token, params) {
  const res = await fetch(`https://slack.com/api/${method}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify(params),
  });
  const json = await res.json().catch(() => null);
  if (!json || !json.ok) throw new Error(`${method}: ${(json && json.error) || res.status}`);
  return json;
}

async function channelApps(token, channel, skip, selfId) {
  const members = await slack('conversations.members', token, { channel, limit: 200 });
  const apps = [];
  for (const id of members.members || []) {
    if (id === selfId) continue;
    const { user } = await slack('users.info', token, { user: id });
    if (!user || !user.is_bot || user.deleted) continue;
    const names = [user.name, user.real_name, user.profile && user.profile.display_name].filter(Boolean).map((n) => n.toLowerCase());
    if (skip.some((s) => s === id || names.includes(s.toLowerCase()))) continue;
    apps.push(id);
  }
  return apps;
}

async function relay(event, token, skip) {
  const auth = await slack('auth.test', token, {});
  const apps = await channelApps(token, event.channel, skip, auth.user_id);
  if (!apps.length) return;
  await slack('chat.postMessage', token, { channel: event.channel, thread_ts: event.ts, text: relayText(apps), unfurl_links: false });
}

export default async (req, context) => {
  if (req.method !== 'POST') return new Response('POST only', { status: 405 });
  const secret = process.env.SLACK_SIGNING_SECRET;
  const token = process.env.SLACK_BOT_TOKEN;
  if (!secret) return new Response('slack relay not configured', { status: 500 });
  const body = await req.text();
  if (!verifySlackSignature({ secret, timestamp: req.headers.get('x-slack-request-timestamp'), body, signature: req.headers.get('x-slack-signature') })) {
    return new Response('bad signature', { status: 401 });
  }
  let payload;
  try { payload = JSON.parse(body); } catch { return new Response('bad payload', { status: 400 }); }
  if (payload.type === 'url_verification') {
    return new Response(JSON.stringify({ challenge: payload.challenge }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  // Slack retries a slow or failed delivery; the retry must not post a second reply.
  if (req.headers.get('x-slack-retry-num')) return new Response('', { status: 200 });
  const event = relayableMessage(payload.event, list(process.env.SLACK_RELAY_CHANNELS));
  if (!event || !token) return new Response('', { status: 200 });
  const work = relay(event, token, list(process.env.SLACK_RELAY_SKIP)).catch((err) => console.error(`slack-relay: ${err && err.message}`));
  if (context && typeof context.waitUntil === 'function') context.waitUntil(work);
  else await work;
  return new Response('', { status: 200 });
};

export const config = { path: '/hooks/slack-relay' };
