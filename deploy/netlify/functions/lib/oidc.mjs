// Verifies GitHub Actions OIDC tokens so only named workflows of this repository can post to Slack.
// No shared secret has to live in GitHub: the token proves which workflow run is calling.
import { createPublicKey, verify } from 'node:crypto';

export const REPO = 'IgorGanapolsky/ThumbGate';
export const AUDIENCE = 'thumbgate-netlify';
export const ISSUER = 'https://token.actions.githubusercontent.com';

const b64json = (part) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

// Returns the token's claims when it is a valid OIDC token from one of this repo's allowed workflow files, else null.
export function verifyWorkflowOidc(token, jwks, workflowFiles, now = Date.now() / 1000) {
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
  const ref = String(claims.job_workflow_ref || claims.workflow_ref || '');
  if (!workflowFiles.some((file) => ref.startsWith(`${REPO}/.github/workflows/${file}@`))) return null;
  if (!(claims.exp > now) || (claims.nbf && claims.nbf > now + 60)) return null;
  return claims;
}

let jwksCache = null;
export async function githubJwks() {
  if (jwksCache && jwksCache.at > Date.now() - 3600_000) return jwksCache.keys;
  const res = await fetch(`${ISSUER}/.well-known/jwks`);
  if (!res.ok) throw new Error(`jwks ${res.status}`);
  jwksCache = { at: Date.now(), keys: await res.json() };
  return jwksCache.keys;
}

export async function postToSlack(payload) {
  const hook = process.env.SLACK_WEBHOOK_URL;
  if (!hook) return new Response('slack not configured', { status: 500 });
  const res = await fetch(hook, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ unfurl_links: false, unfurl_media: false, ...payload }),
  });
  return new Response(res.ok ? 'sent' : `slack ${res.status}`, { status: res.ok ? 200 : 502 });
}
