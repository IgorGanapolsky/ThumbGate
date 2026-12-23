// Posts the once-a-day digest (what shipped, what is stuck, installs and orders) to Slack with the ThumbGate app bot token
// (SLACK_BOT_TOKEN, the same one entire-to-slack uses). The old SLACK_WEBHOOK_URL relay answered 404 and nothing reached Slack.
const CHANNEL_NAME = process.env.SLACK_DIGEST_CHANNEL || 'entire';
// The workflow (.github/workflows/slack-daily-digest.yml) gathers the facts from GitHub and the live
// site, and proves who it is with a GitHub Actions OIDC token.
import { githubJwks, verifyWorkflowOidc, REPO } from './lib/oidc.mjs';
import { post } from './entire-to-slack.mjs';
import { clean, headline } from './lib/plain.mjs';

const WORKFLOWS = ['slack-daily-digest.yml'];
export const verifyDigestOidc = (token, jwks, now) => verifyWorkflowOidc(token, jwks, WORKFLOWS, now);

const num = (n) => (Number.isInteger(n) && n >= 0 ? n : 0);
const version = (v) => (/^\d+\.\d+\.\d+$/.test(String(v || '')) ? v : 'unknown');
const prLine = (p) => `• <https://github.com/${REPO}/pull/${Number(p.number)}|#${Number(p.number)}> ${clean(headline(p.title), 90)}`;

export function formatDigest(d) {
  if (!d || typeof d !== 'object') return null;
  const merged = (Array.isArray(d.merged) ? d.merged : []).filter((p) => Number(p.number) > 0);
  const waiting = (Array.isArray(d.waiting) ? d.waiting : []).filter((p) => Number(p.number) > 0);
  const mergedTotal = Math.max(num(d.mergedCount), merged.length);
  const live = version(d.liveVersion);
  const npm = version(d.npmVersion);
  const shown = d.mergedAvailable === false ? '_unavailable (GitHub did not answer)_' : merged.slice(0, 8).map(prLine).join('\n') || '_Nothing merged in the last 24 hours._';
  const more = mergedTotal > 8 ? `\n…and ${mergedTotal - 8} more` : '';
  const queue = d.openAvailable === false ? '_unavailable (GitHub did not answer)_' : waiting.length ? waiting.slice(0, 5).map((p) => `${prLine(p)}${p.note ? ` _(${clean(p.note, 40)})_` : ''}`).join('\n') : '_Nothing waiting._';
  const total = num(d.openCount) || waiting.length;
  const m = d.metrics && typeof d.metrics === 'object' ? d.metrics : {};
  const stat = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? String(v) : typeof v === 'string' && v ? clean(v, 60) : 'unavailable');
  const numbers = `*Installs (npm downloads):* ${stat(m.downloadsDay)} yesterday, ${stat(m.downloadsWeek)} last 7 days\n*Last 30 days:* ${stat(m.installs)} installs (${stat(m.activeInstalls)} active), ${stat(m.checkoutViews)} checkout views after a first block, ${stat(m.checkoutsStarted)} Pro checkouts started, ${stat(m.paidOrders)} paid orders`;
  const sections = [
    `Daily digest ${clean(d.date, 20)}: thumbgate.ai v${live}, npm v${npm}.`,
    numbers.replace(/\*/g, ''),
    `Finished in the last 24 hours: ${d.mergedAvailable === false ? 'unavailable' : mergedTotal}. ${d.mergedAvailable === false ? '' : merged.slice(0, 8).map((p) => `#${Number(p.number)} ${clean(headline(p.title), 90)}`).join('; ')}`,
    `Stuck or waiting: ${d.openAvailable === false ? 'unavailable' : total}. ${d.openAvailable === false ? '' : waiting.slice(0, 5).map((p) => `#${Number(p.number)} ${clean(headline(p.title), 90)}${p.note ? ` (${clean(p.note, 40)})` : ''}`).join('; ')}`,
  ];
  const plain = sections.join('\n').slice(0, 3000);
  return {
    text: plain,
    blocks: [
      { type: 'header', text: { type: 'plain_text', text: `ThumbGate daily digest · ${clean(d.date, 20)}` } },
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `:white_check_mark: *Live now:* thumbgate.ai runs *v${live}*, npm shows *v${npm}*.`,
        },
      },
      { type: 'section', text: { type: 'mrkdwn', text: numbers } },
      { type: 'section', text: { type: 'mrkdwn', text: `*Finished in the last 24 hours (${d.mergedAvailable === false ? 'unavailable' : mergedTotal})*\n${shown}${more}` } },
      { type: 'section', text: { type: 'mrkdwn', text: `*Stuck or waiting (${d.openAvailable === false ? 'unavailable' : `${total} open`})*\n${queue}` } },
      { type: 'context', elements: [{ type: 'mrkdwn', text: `<https://github.com/${REPO}/pulls|All open PRs>  ·  <https://thumbgate.ai/health|Health>` }] },
    ],
  };
}

export default async (req) => {
  if (req.method !== 'POST') return new Response('POST only', { status: 405 });
  const token = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  const claims = verifyDigestOidc(token, await githubJwks().catch(() => null));
  if (!claims) return new Response('bad token', { status: 401 });
  let digest;
  try {
    digest = JSON.parse(await req.text());
  } catch {
    return new Response('bad json', { status: 400 });
  }
  const payload = formatDigest(digest);
  if (!payload) return new Response('ignored', { status: 202 });
  const bot = process.env.SLACK_BOT_TOKEN;
  if (!bot) return new Response('slack bot token not configured', { status: 500 });
  try {
    await post(bot, CHANNEL_NAME, payload);
    return new Response('sent digest-v2', { status: 200 });
  } catch (err) {
    const detail = String((err && err.message) || err).slice(0, 200);
    console.error('daily-digest: post failed:', detail);
    if (err && err.code === 'no_channel') return new Response('slack channel not found', { status: 424 });
    if (/account_inactive|invalid_auth|token_revoked|not_authed/.test(detail)) return new Response('slack_token_dead', { status: 502 });
    return new Response('slack post failed', { status: 502 });
  }
};

export const config = { path: '/hooks/daily-digest' };
