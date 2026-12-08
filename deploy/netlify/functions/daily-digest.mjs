// Posts the once-a-day "what shipped, what is waiting" digest to Slack #netlify.
// The workflow (.github/workflows/slack-daily-digest.yml) gathers the facts from GitHub and the live
// site, and proves who it is with a GitHub Actions OIDC token.
import { githubJwks, postToSlack, verifyWorkflowOidc, REPO } from './lib/oidc.mjs';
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
  const insync = live !== 'unknown' && live === npm;
  const shown = merged.slice(0, 8).map(prLine).join('\n') || '_Nothing merged in the last 24 hours._';
  const more = mergedTotal > 8 ? `\n…and ${mergedTotal - 8} more` : '';
  const queue = waiting.length ? waiting.slice(0, 5).map((p) => `${prLine(p)}${p.note ? ` _(${clean(p.note, 40)})_` : ''}`).join('\n') : '_Nothing waiting._';
  const total = num(d.openCount) || waiting.length;
  return {
    text: `Daily digest: ${mergedTotal} shipped, ${total} waiting. Live ${live}.`,
    blocks: [
      { type: 'header', text: { type: 'plain_text', text: `ThumbGate daily digest · ${clean(d.date, 20)}` } },
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `:white_check_mark: *Live now:* thumbgate.ai runs *v${live}*, npm has *v${npm}*${insync ? ' (in sync)' : ' (out of sync, a release may still be rolling out)'}.`,
        },
      },
      { type: 'section', text: { type: 'mrkdwn', text: `*Shipped in the last 24 hours (${mergedTotal})*\n${shown}${more}` } },
      { type: 'section', text: { type: 'mrkdwn', text: `*Waiting (${total} open)*\n${queue}` } },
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
  return postToSlack(payload);
};

export const config = { path: '/hooks/daily-digest' };
