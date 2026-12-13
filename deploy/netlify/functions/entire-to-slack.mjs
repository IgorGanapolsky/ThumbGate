// Posts Entire (entire.com) check results to Slack #entire.
// The workflow .github/workflows/entire-to-slack.yml runs on every finished "Entire Gates" check run and proves who it
// is with a GitHub Actions OIDC token, so no webhook secret lives in GitHub. The post uses the ThumbGate Slack app bot
// token already on this site (SLACK_BOT_TOKEN, chat:write); the channel is found by name, so no id has to be pasted.
import { AUDIENCE, REPO, githubJwks, verifyWorkflowOidc } from './lib/oidc.mjs';
import { clean } from './lib/plain.mjs';

export { AUDIENCE, REPO };

const WORKFLOWS = ['entire-to-slack.yml'];
export const CHANNEL_NAME = process.env.SLACK_ENTIRE_CHANNEL || 'entire';
const postedChecks = new Map();
const DEDUPE_TTL_MS = 24*60*60*1000;

export const verifyOidc = (token, jwks, now) => verifyWorkflowOidc(token, jwks, WORKFLOWS, now);

const ICON = { success: ':white_check_mark:', failure: ':x:', neutral: ':information_source:', cancelled: ':no_entry_sign:', timed_out: ':x:', action_required: ':warning:' };

// Slack message for one finished Entire check, or null when it is not a final verdict.
export function formatEntire(report) {
  const pr = Number(report?.pr);
  const conclusion = String(report?.conclusion || '');
  // neutral = "no trail tracks this branch" (gates do not apply): not a verdict worth a card.
  if (!conclusion || conclusion === 'skipped' || conclusion === 'neutral') return null;
  // "CI checks have not passed" only means CI was still running or red at that moment; CI already reports that.
  const raw = String(report.summary || '');
  if (conclusion === 'failure' && /CI checks have not passed/i.test(raw) && !/❌[^\n]*\*\*Findings/i.test(raw)) return null;
  const name = clean(report.name || 'Entire Gates', 60);
  const summary = String(report.summary || '').replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<$2|$1>').replace(/\*\*/g, '*').slice(0, 1200);
  const prLink = Number.isInteger(pr) && pr > 0 ? `<https://github.com/${REPO}/pull/${pr}|PR #${pr}>` : 'main';
  const title = clean(report.prTitle || report.title || '', 100);
  const links = [prLink];
  const url = String(report.url || '');
  if (url.startsWith('https://')) links.push(`<${url}|Check run>`);
  return {
    text: `${name} ${conclusion} on ${Number.isInteger(pr) && pr > 0 ? `PR #${pr}` : 'main'}`,
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: `${ICON[conclusion] || ':grey_question:'} *${name}: ${conclusion}* · ${prLink}${title ? `\n${title}` : ''}` } },
      ...(summary ? [{ type: 'section', text: { type: 'mrkdwn', text: summary } }] : []),
      { type: 'context', elements: [{ type: 'mrkdwn', text: links.join('  ·  ') }] },
    ],
  };
}

async function slack(method, token, params, json = false) {
  const res = await fetch(`https://slack.com/api/${method}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': json ? 'application/json; charset=utf-8' : 'application/x-www-form-urlencoded' },
    body: json ? JSON.stringify(params) : new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString(),
  });
  const reply = await res.json().catch(() => null);
  if (!reply || !reply.ok) throw new Error(`${method}: ${(reply && reply.error) || res.status}`);
  return reply;
}

// Public channels need no listing scope: chat.postMessage accepts the plain name. Private ones need the id, so fall back to a lookup.
async function post(bot, name, payload) {
  const send = (channel) => slack('chat.postMessage', bot, { channel, unfurl_links: false, unfurl_media: false, ...payload }, true);
  try {
    return await send(name);
  } catch (err) {
    if (!/channel_not_found|not_in_channel/.test(String(err.message))) throw err;
  }
  for (const types of ['public_channel', 'private_channel']) {
    let cursor = '';
    do {
      const page = await slack('conversations.list', bot, { types, exclude_archived: 'true', limit: 200, ...(cursor ? { cursor } : {}) }).catch(() => null);
      const hit = (page?.channels || []).find((c) => c.name === name);
      if (hit) {
        if (!hit.is_member) await slack('conversations.join', bot, { channel: hit.id }).catch(() => null);
        return send(hit.id);
      }
      cursor = page?.response_metadata?.next_cursor || '';
    } while (cursor);
  }
  const err = new Error(`channel #${name} not found: invite the ThumbGate app`);
  err.code = 'no_channel';
  throw err;
}

export default async (req) => {
  if (req.method !== 'POST') return new Response('POST only', { status: 405 });
  const token = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  const claims = verifyOidc(token, await githubJwks().catch(() => null));
  if (!claims) return new Response('bad token', { status: 401 });
  let report;
  try {
    report = JSON.parse(await req.text());
  } catch {
    return new Response('bad json', { status: 400 });
  }
  const checkRunId = report?.checkRunId;
  if (!Number.isSafeInteger(checkRunId) || checkRunId <= 0) return new Response('bad check run id', { status: 400 });
  const conclusion = String(report?.conclusion || '');
  if (!['success', 'failure', 'neutral'].includes(conclusion)) return new Response('quiet: unsupported conclusion', { status: 202 });
  const payload = formatEntire(report);
  if (!payload) return new Response('quiet: not a final verdict', { status: 202 });
  const bot = process.env.SLACK_BOT_TOKEN;
  if (!bot) return new Response('slack bot token not configured', { status: 500 });
  const now = Date.now();
  for (const [key, expiresAt] of postedChecks) {
    if (expiresAt <= now) postedChecks.delete(key);
  }
  const dedupeKey = `${report.pr}:${checkRunId}`;
  if (postedChecks.has(dedupeKey)) {
    return new Response(JSON.stringify({ posted: false, deduped: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  postedChecks.set(dedupeKey, now + DEDUPE_TTL_MS);
  try {
    await post(bot, CHANNEL_NAME, payload);
    return new Response('sent', { status: 200 });
  } catch (err) {
    postedChecks.delete(dedupeKey);
    return new Response(String(err.message || err).slice(0, 200), { status: err.code === 'no_channel' ? 424 : 502 });
  }
};

export const config = { path: '/hooks/entire' };
