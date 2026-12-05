// Posts the PR visual check (.github/workflows/netlify-visual-check.yml) to Slack #netlify.
// The workflow proves who it is with a GitHub Actions OIDC token, so no shared secret
// has to live in GitHub: only a run of this repository's workflow can post here.
import { createPublicKey, verify } from 'node:crypto';

export const REPO = 'IgorGanapolsky/ThumbGate';
export const AUDIENCE = 'thumbgate-netlify';
const ISSUER = 'https://token.actions.githubusercontent.com';
const WORKFLOW = `${REPO}/.github/workflows/netlify-visual-check.yml@`;

const b64json = (part) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

// Returns the token's claims when it is a valid OIDC token from this repo's visual-check workflow, else null.
export function verifyOidc(token, jwks, now = Date.now() / 1000) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  let header;
  let claims;
  try {
    header = b64json(parts[0]);
    claims = b64json(parts[1]);
  } catch {
    return null;
  }
  if (header.alg !== 'RS256') return null;
  const jwk = (jwks?.keys || []).find((k) => k.kid === header.kid);
  if (!jwk) return null;
  let ok = false;
  try {
    ok = verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(parts[2], 'base64url'));
  } catch {
    return null;
  }
  if (!ok) return null;
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (claims.iss !== ISSUER || !aud.includes(AUDIENCE) || claims.repository !== REPO) return null;
  if (!String(claims.job_workflow_ref || claims.workflow_ref || '').startsWith(WORKFLOW)) return null;
  if (!(claims.exp > now) || (claims.nbf && claims.nbf > now + 60)) return null;
  return claims;
}

const clean = (text, max) => {
  const line = String(text || '').split('\n')[0].replace(/[<>&|*_~`]/g, '').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

// One Slack line. Every value is re-checked here, so a token alone cannot post arbitrary text.
export function formatVisual(report) {
  const pr = Number(report?.pr);
  if (!Number.isInteger(pr) || pr <= 0) return null;
  const sha = /^[0-9a-f]{7,40}$/i.test(String(report.sha || '')) ? ` (${String(report.sha).slice(0, 7)})` : '';
  const pages = (Array.isArray(report.pages) ? report.pages : []).slice(0, 6).map((p) => {
    const name = clean(p.page, 60);
    const pct = Number(p.changedPct);
    if (p.status === 'new' || p.status === 'removed') return `${name} ${p.status}`;
    if (p.status === 'changed') return `${name} ${Number.isFinite(pct) && pct > 0 ? `${pct}% changed` : 'layout height changed'}`;
    return `${name} no visual change`;
  }).filter((s) => s.trim());
  if (!pages.length) return null;
  const changed = pages.some((s) => !s.endsWith('no visual change'));
  let text = `${changed ? ':frame_with_picture:' : ':white_circle:'} PR #${pr} visual check${sha} · ${pages.join(', ')}`;
  const artifact = String(report.artifactUrl || '');
  if (artifact.startsWith(`https://github.com/${REPO}/actions/runs/`)) text += ` · <${artifact}|screenshots>`;
  text += ` <https://deploy-preview-${pr}--thumbgate.netlify.app|preview>`;
  return text;
}

let jwksCache = null;
async function githubJwks() {
  if (jwksCache && jwksCache.at > Date.now() - 3600_000) return jwksCache.keys;
  const res = await fetch(`${ISSUER}/.well-known/jwks`);
  if (!res.ok) throw new Error(`jwks ${res.status}`);
  jwksCache = { at: Date.now(), keys: await res.json() };
  return jwksCache.keys;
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
  const text = formatVisual(report);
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

export const config = { path: '/hooks/visual-check' };
