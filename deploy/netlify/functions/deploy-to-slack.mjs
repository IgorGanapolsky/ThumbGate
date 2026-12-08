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

// Only things a human has to act on reach Slack: failed deploys. Successful previews and skipped
// builds are routine (one fires per push), so they stay out of the channel. Site changes are
// announced once per PR by visual-check.mjs, and production status by the daily digest.
export function formatDeploy(deploy) {
  if (!deploy || typeof deploy !== 'object') return null;
  if (deploy.state !== 'error' || isSkippedBuild(deploy)) return null;
  const title = clean(deploy.title);
  const url = target(deploy, false);
  const reason = clean(deploy.error_message, 140) || 'see the build log';
  const where = deploy.context === 'production' ? 'Production (thumbgate.netlify.app)' : label(deploy);
  const lines = [`:rotating_light: *Netlify build failed: ${where}*`];
  if (title) lines.push(`Change: ${title}`);
  lines.push(`Why: ${reason}`);
  lines.push('Impact: ' + (deploy.context === 'production' ? 'the Netlify copy is stale. thumbgate.ai (Railway) is not affected.' : 'the PR preview is unavailable. Nothing live is affected.'));
  let text = lines.join('\n');
  if (url) text += `\n<${url}|Open the build log>`;
  if (deploy.context === 'deploy-preview' && deploy.review_url) text += `  ·  <${deploy.review_url}|Pull request>`;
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
