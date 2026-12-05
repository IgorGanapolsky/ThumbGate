// Relays Netlify deploy notifications to Slack as one compact line.
// Netlify's free plan has no Slack app, but it can POST signed deploy events.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

// Netlify signs with a JWS (HS256) whose payload holds the body's sha256.
export function verifySignature(token, body, secret) {
  if (!token || !secret) return false;
  const parts = String(token).split('.');
  if (parts.length !== 3) return false;
  const [header, payload, signature] = parts;
  const expected = createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url');
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return false;
  let claims;
  try {
    claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return false;
  }
  const digest = createHash('sha256').update(body).digest('hex');
  return claims.iss === 'netlify' && claims.sha256 === digest;
}

function clean(text, max = 80) {
  const line = String(text || '').split('\n')[0].replace(/[<>&|]/g, '').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function label(deploy) {
  if (deploy.context === 'deploy-preview' && deploy.review_id) return `PR #${deploy.review_id}`;
  if (deploy.context === 'production') return 'production';
  return `branch ${clean(deploy.branch, 40)}`;
}

function target(deploy, ok) {
  if (ok) return deploy.links?.permalink || deploy.deploy_ssl_url || deploy.ssl_url || '';
  if (deploy.admin_url && deploy.id) return `${deploy.admin_url}/deploys/${deploy.id}`;
  return deploy.admin_url || '';
}

// ignore.sh cancels production builds when no Netlify file changed. Netlify reports that as an
// error, but it is the intended skip, so it must not read as a failed deploy.
export function isSkippedBuild(deploy) {
  return deploy.skipped === true || /no content change/i.test(String(deploy.error_message || ''));
}

export function formatDeploy(deploy) {
  if (!deploy || typeof deploy !== 'object') return null;
  if (deploy.state === 'error' && isSkippedBuild(deploy)) {
    const title = clean(deploy.title);
    return `:fast_forward: ${label(deploy)} build skipped (no site change)${title ? ` · ${title}` : ''}`;
  }
  const ok = deploy.state === 'ready';
  if (!ok && deploy.state !== 'error') return null;
  const preview = deploy.context === 'deploy-preview';
  const title = clean(deploy.title);
  const url = target(deploy, ok);
  const sha = /^[0-9a-f]{7,40}$/i.test(String(deploy.commit_ref || '')) ? ` (${deploy.commit_ref.slice(0, 7)})` : '';
  const parts = [`${ok ? ':white_check_mark:' : ':x:'} ${label(deploy)} ${ok ? (preview ? 'preview ready' : 'deployed') : 'deploy failed'}${sha}`];
  if (title) parts.push(title);
  if (!ok) parts.push(clean(deploy.error_message, 100) || 'see log');
  let text = parts.join(' · ');
  if (url) text += ` · <${url}|${ok ? 'open' : 'log'}>`;
  if (preview && deploy.review_url) text += ` <${deploy.review_url}|PR>`;
  return text;
}

export default async (req) => {
  if (req.method !== 'POST') return new Response('POST only', { status: 405 });
  const body = await req.text();
  const secret = process.env.NETLIFY_WEBHOOK_SECRET;
  if (!verifySignature(req.headers.get('x-webhook-signature'), body, secret)) {
    return new Response('bad signature', { status: 401 });
  }
  let deploy;
  try {
    deploy = JSON.parse(body);
  } catch {
    return new Response('bad json', { status: 400 });
  }
  const text = formatDeploy(deploy);
  if (!text) return new Response('ignored', { status: 202 });
  const hook = process.env.SLACK_WEBHOOK_URL;
  if (!hook) return new Response('slack not configured', { status: 500 });
  const res = await fetch(hook, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text, unfurl_links: false, unfurl_media: false }),
  });
  return new Response(res.ok ? 'sent' : `slack ${res.status}`, { status: res.ok ? 200 : 502 });
};

export const config = { path: '/hooks/netlify-deploy' };
