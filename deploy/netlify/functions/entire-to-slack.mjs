// Posts Entire (entire.com) check results to Slack #entire.
// The workflow .github/workflows/entire-to-slack.yml runs on every finished "Entire Gates" check run and proves who it
// is with a GitHub Actions OIDC token, so no webhook secret lives in GitHub. The post uses the ThumbGate Slack app bot
// token already on this site (SLACK_BOT_TOKEN, chat:write); the channel is found by name, so no id has to be pasted.
import { AUDIENCE, REPO, githubJwks, verifyWorkflowOidc } from './lib/oidc.mjs';
import { clean } from './lib/plain.mjs';

export { AUDIENCE, REPO };

const WORKFLOWS = ['entire-to-slack.yml'];
export const CHANNEL_NAME = process.env.SLACK_ENTIRE_CHANNEL || 'entire';

export const verifyOidc = (token, jwks, now) => verifyWorkflowOidc(token, jwks, WORKFLOWS, now);

const ICON = { success: ':white_check_mark:', failure: ':x:', neutral: ':information_source:', cancelled: ':no_entry_sign:', timed_out: ':x:', action_required: ':warning:' };

// Slack message for one finished Entire check, or null when it is not a final verdict.
export function formatEntire(report) {
  const pr = Number(report?.pr);
  const conclusion = String(report?.conclusion || '');
  if (!conclusion || conclusion === 'skipped') return null;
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

async function findChannel(token, name) {
  let cursor = '';
  do {
    const page = await slack('conversations.list', token, { types: 'public_channel,private_channel', exclude_archived: 'true', limit: 200, ...(cursor ? { cursor } : {}) });
    const hit = (page.channels || []).find((c) => c.name === name);
    if (hit) return hit;
    cursor = page.response_metadata?.next_cursor || '';
  } while (cursor);
  return null;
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
  const payload = formatEntire(report);
  if (!payload) return new Response('quiet: not a final verdict', { status: 202 });
  const bot = process.env.SLACK_BOT_TOKEN;
  if (!bot) return new Response('slack bot token not configured', { status: 500 });
  try {
    const channel = await findChannel(bot, CHANNEL_NAME);
    if (!channel) return new Response(`channel #${CHANNEL_NAME} not found: invite the ThumbGate app`, { status: 424 });
    if (!channel.is_member) await slack('conversations.join', bot, { channel: channel.id }).catch(() => null);
    await slack('chat.postMessage', bot, { channel: channel.id, unfurl_links: false, unfurl_media: false, ...payload }, true);
    return new Response('sent', { status: 200 });
  } catch (err) {
    return new Response(String(err.message || err).slice(0, 200), { status: 502 });
  }
};

export const config = { path: '/hooks/entire' };
