// New unaddressed human posts get one in-thread request for ownership.
// SLACK_RELAY_CHANNELS: comma-separated channel IDs. Without it only agent-cockpit is eligible.
// SLACK_RELAY_OWNER: one bot user ID (defaults to the exact Slack username instinct).
// SLACK_RELAY_SKIP: extra excluded names or IDs. Direct mentions stay under human control.
// Uses the signing secret and bot token only. Legacy DM, SOLO and AS_USER settings are inert.
import { verifySlackSignature } from './slack-feedback.mjs';

const DEFAULT_SKIP = ['ChatGPT', 'Kite', 'Dust', 'Viktor', 'Demi', 'Muse', 'GitHub', 'Hermes'];
const MARKER = 'Owner requested';
const UNASSIGNED = 'Unassigned — no eligible relay owner. Check channel membership and SLACK_RELAY_OWNER.';
const list = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);

// Returns the message worth relaying, or null.
export function relayableMessage(event, allowedChannels = []) {
  if (!event || event.type !== 'message') return null;
  // file_share is a human message with an attachment (screenshot, PDF); Igor's posts carry one, so it must relay.
  if ((event.subtype && event.subtype !== 'file_share') || event.bot_id || event.bot_profile || event.app_id) return null;
  if (!event.user || !event.channel || !event.ts) return null;
  if (event.thread_ts && event.thread_ts !== event.ts) return null;
  if (allowedChannels.length && !allowedChannels.includes(event.channel)) return null;
  const hasFiles = Array.isArray(event.files) && event.files.length > 0;
  if (!String(event.text || '').trim() && !hasFiles) return null;
  if (event.channel_type === 'im' || event.channel_type === 'mpim' || event.channel.startsWith('D')) return null;
  if (/<(?:@[UW][A-Z0-9]+|!(?:here|everyone|channel|subteam))(?=[>|^])/.test(event.text || '')) return null;
  return event;
}

export function relayText(owner) {
  if (typeof owner !== 'string' || !/^[UW][A-Z0-9]+$/.test(owner)) return UNASSIGNED;
  return `<@${owner}> ${MARKER}. Reply here with ACCEPTED and a checkpoint (ET), or BLOCKED and the missing dependency. Close with VERIFIED and a link to the tested result. If it fails, give the next check. A handoff alone stays open.`;
}

// conversations.members and users.info only read form-encoded arguments (JSON is ignored), so reads are form-encoded.
// chat.postMessage accepts JSON, so it keeps the JSON body.
async function slack(method, token, params, { json = false } = {}) {
  const res = await fetch(`https://slack.com/api/${method}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': json ? 'application/json; charset=utf-8' : 'application/x-www-form-urlencoded' },
    body: json ? JSON.stringify(params) : new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString(),
  });
  const reply = await res.json().catch(() => null);
  if (!reply || !reply.ok) throw new Error(`${method}: ${(reply && reply.error) || res.status}`);
  return reply;
}

async function selectOwner(token, channel, skip, selfId) {
  const ids = [];
  let cursor = '';
  do {
    const page = await slack('conversations.members', token, cursor ? { channel, limit: 200, cursor } : { channel, limit: 200 });
    ids.push(...(page.members || []));
    cursor = (page.response_metadata && page.response_metadata.next_cursor) || '';
  } while (cursor);
  const configured = String(process.env.SLACK_RELAY_OWNER || '').trim();
  const matches = new Set();
  for (const id of ids) {
    if (id === selfId || (configured && configured !== id)) continue;
    const { user } = await slack('users.info', token, { user: id });
    if (!user || !user.is_bot || user.deleted) continue;
    const names = [user.name, user.real_name, user.profile && user.profile.display_name].filter(Boolean).map((n) => n.toLowerCase());
    if (skip.some((s) => s === id || names.includes(s.toLowerCase()))) continue;
    if (configured || user.name === 'instinct') matches.add(id);
  }
  return matches.size === 1 ? [...matches][0] : null;
}

async function alreadyPosted(token, event, selfId) {
  let cursor = '';
  do {
    const page = await slack('conversations.replies', token, {
      channel: event.channel, ts: event.ts, limit: 100, ...(cursor ? { cursor } : {}),
    });
    if ((page.messages || []).some((m) => m.user === selfId &&
      [MARKER, UNASSIGNED, 'Everyone answer in this thread'].some((tag) => String(m.text || '').includes(tag)))) return true;
    cursor = page.response_metadata?.next_cursor || '';
  } while (cursor);
  return false;
}

// Coalesce concurrent callbacks within one instance. Slack retry headers and
// persisted thread replies cover redeliveries after completion on other instances.
const pending = new Set();
async function relay(event, token, channels) {
  const key = `${event.channel}/${event.ts}`;
  if (pending.has(key)) return;
  pending.add(key);
  try {
    const channel = event.channel;
    if (!channels.length) {
      const info = await slack('conversations.info', token, { channel });
      if (info.channel?.name !== 'agent-cockpit') return;
    }
    const auth = await slack('auth.test', token, {});
    if (!auth.user_id || auth.user_id === event.user) return;
    const skip = [...DEFAULT_SKIP, ...list(process.env.SLACK_RELAY_SKIP)];
    const owner = await selectOwner(token, channel, skip, auth.user_id);
    if (await alreadyPosted(token, event, auth.user_id)) return;
    await slack('chat.postMessage', token, {
      channel, thread_ts: event.ts, text: relayText(owner), unfurl_links: false,
    }, { json: true });
  } finally {
    pending.delete(key);
  }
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
  const channels = list(process.env.SLACK_RELAY_CHANNELS);
  const event = relayableMessage(payload.event, channels);
  if (!event || !token) return new Response('', { status: 200 });
  const work = relay(event, token, channels).catch((err) => console.error(`slack-relay: ${err && err.message}`));
  if (context && typeof context.waitUntil === 'function') context.waitUntil(work);
  else await work;
  return new Response('', { status: 200 });
};

export const config = { path: '/hooks/slack-relay' };
