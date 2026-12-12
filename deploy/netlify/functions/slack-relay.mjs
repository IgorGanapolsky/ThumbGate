// Slack Events API -> "every agent addresses every message".
// Slack apps only wake on a real @mention. When a human posts a top-level message in one of the agent channels,
// this function replies in its thread with real mentions of every other app in that channel, so each one answers
// with what it did plus receipts. Bot messages, edits, thread replies and messages that already mention several
// apps are ignored, which also keeps the relay from answering itself.
// Needs SLACK_SIGNING_SECRET and SLACK_BOT_TOKEN (bot scopes: channels:history, channels:read, users:read, chat:write).
// Some agents (Dot) ignore mentions written by an app. SLACK_USER_TOKEN (user scope chat:write) plus SLACK_RELAY_AS_USER (comma-separated app names or ids)
// makes the relay post a second reply mentioning just those apps as the person, so they answer too.
// SLACK_RELAY_SOLO / SLACK_RELAY_DM (comma-separated app names): own single-mention reply / direct message per agent.
// SLACK_RELAY_CHANNELS (comma-separated channel ids) limits the channels; SLACK_RELAY_SKIP (comma-separated app names or ids) leaves apps out.
import { verifySlackSignature } from './slack-feedback.mjs';

const MAX_MENTIONS_ALREADY = 3;
const DOC = 'https://docs.google.com/document/d/1TCdfHIUgEgH7fwZ-Slq5svWOKOV5WDtHY38C6exW8b4/edit';
const ASK = `Igor posted above. Everyone answer in this thread now with what you DID plus receipts (URLs, ids). No waiting for a mention, no "I can't" without trying another free route. Coordinate: read the shared Drive log ${DOC} (newest entries at the bottom), append one STARTED line for the part you take so nobody doubles up, then append a RESULT line with a receipt when done. If a tool or access is missing, do the part you can and stay quiet about the rest; do not post a refusal.`;
// Apps that never answer in Slack are never mentioned (Igor 2026-12-09: ChatGPT app removed).
// Out of credits or never answer (Igor 2026-12-12: repeated pings, refusals): Kite, Dust, Viktor, Demi, Muse, GitHub. Remove from SLACK_RELAY_SKIP/here once fixed.
const DEFAULT_SKIP = ['ChatGPT', 'Kite', 'Dust', 'Viktor', 'Demi', 'Muse', 'GitHub'];
// One message mentions everyone (Igor 2026-12-12: the same text posted 3+ times). SLACK_RELAY_SOLO is opt-in only. Dot and Kiwi also get a DM.
const DEFAULT_SOLO = [];
const DEFAULT_DM = ['iganapolsky-dot', 'Kiwi'];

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
  const mentions = (String(event.text).match(/<@[UW][A-Z0-9]+>/g) || []).length;
  if (mentions >= MAX_MENTIONS_ALREADY) return null;
  return event;
}

export function mentionedIds(text) {
  return new Set((String(text || '').match(/<@([UW][A-Z0-9]+)>/g) || []).map((m) => m.slice(2, -1)));
}

export function relayText(botIds) {
  return `${botIds.map((id) => `<@${id}>`).join(' ')} ${ASK}`;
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

async function channelApps(token, channel, skip, selfId) {
  const ids = [];
  let cursor = '';
  do {
    const page = await slack('conversations.members', token, cursor ? { channel, limit: 200, cursor } : { channel, limit: 200 });
    ids.push(...(page.members || []));
    cursor = (page.response_metadata && page.response_metadata.next_cursor) || '';
  } while (cursor);
  const apps = [];
  for (const id of ids) {
    if (id === selfId) continue;
    const { user } = await slack('users.info', token, { user: id });
    if (!user || !user.is_bot || user.deleted) continue;
    const names = [user.name, user.real_name, user.profile && user.profile.display_name].filter(Boolean).map((n) => n.toLowerCase());
    if (skip.some((s) => s === id || names.includes(s.toLowerCase()))) continue;
    apps.push({ id, names: [id.toLowerCase(), ...names] });
  }
  return apps;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isPicked = (app, names) => app.names.some((n) => names.includes(n));

// Agents named in SLACK_RELAY_SOLO get their own reply that mentions only them (a group mention does not wake Pally).
// Agents named in SLACK_RELAY_DM also get a direct message with a link to the post (Dot answers only DMs and hand-typed mentions).
// Each send is isolated so one failing agent never stops the rest.
async function relay(event, token, skip) {
  const auth = await slack('auth.test', token, {});
  // An app the person already @mentioned was woken by that mention; a second relay mention would interrupt its turn
  // (Hermes drops the first message: "interrupted before processing started"), so it is left out of the relay.
  const alreadyMentioned = mentionedIds(event.text);
  const apps = (await channelApps(token, event.channel, skip, auth.user_id)).filter((a) => !alreadyMentioned.has(a.id));
  if (!apps.length) return;
  const solo = (process.env.SLACK_RELAY_SOLO === undefined ? DEFAULT_SOLO : list(process.env.SLACK_RELAY_SOLO)).map((n) => n.toLowerCase());
  const dm = (process.env.SLACK_RELAY_DM === undefined ? DEFAULT_DM : list(process.env.SLACK_RELAY_DM)).map((n) => n.toLowerCase());
  const soloApps = apps.filter((a) => isPicked(a, solo));
  const groupApps = apps.filter((a) => !soloApps.includes(a));
  const post = (channel, text, extra = {}) => slack('chat.postMessage', token, { channel, text, unfurl_links: false, ...extra }, { json: true });
  // Never post the same ask twice in one thread (retries, parallel events).
  const prior = await slack('conversations.replies', token, { channel: event.channel, ts: event.ts, limit: 20 }).catch(() => ({ messages: [] }));
  if ((prior.messages || []).some((m) => m.user === auth.user_id && String(m.text || '').includes('Everyone answer in this thread'))) return;
  if (groupApps.length) await post(event.channel, relayText(groupApps.map((a) => a.id)), { thread_ts: event.ts });
  for (const app of soloApps) {
    await sleep(1100); // Slack allows about one message a second per channel
    await post(event.channel, relayText([app.id]), { thread_ts: event.ts }).catch((err) => console.error(`slack-relay solo ${app.id}: ${err.message}`));
  }
  // Slack refuses bot-to-bot DMs (cannot_dm_bot), so DMs go out as the person and only when SLACK_USER_TOKEN is set.
  const dmToken = process.env.SLACK_USER_TOKEN;
  for (const app of dmToken ? apps.filter((a) => isPicked(a, dm)) : []) {
    try {
      const opened = await slack('conversations.open', dmToken, { users: app.id });
      const link = await slack('chat.getPermalink', token, { channel: event.channel, message_ts: event.ts }).then((r) => r.permalink).catch(() => '');
      await slack('chat.postMessage', dmToken, { channel: opened.channel.id, text: `${link ? `${link}\n` : ''}${ASK}`, unfurl_links: false }, { json: true });
    } catch (err) {
      console.error(`slack-relay dm ${app.id}: ${err.message}`);
    }
  }
  const asUser = list(process.env.SLACK_RELAY_AS_USER).map((n) => n.toLowerCase());
  const userToken = process.env.SLACK_USER_TOKEN;
  const picked = userToken ? apps.filter((a) => isPicked(a, asUser)) : [];
  if (picked.length) {
    await slack('chat.postMessage', userToken, { channel: event.channel, thread_ts: event.ts, text: relayText(picked.map((a) => a.id)), unfurl_links: false }, { json: true });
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
  const event = relayableMessage(payload.event, list(process.env.SLACK_RELAY_CHANNELS));
  if (!event || !token) return new Response('', { status: 200 });
  const work = relay(event, token, [...DEFAULT_SKIP, ...list(process.env.SLACK_RELAY_SKIP)]).catch((err) => console.error(`slack-relay: ${err && err.message}`));
  if (context && typeof context.waitUntil === 'function') context.waitUntil(work);
  else await work;
  return new Response('', { status: 200 });
};

export const config = { path: '/hooks/slack-relay' };
