// ThumbGate as a Linear agent (actor=app). Linear POSTs an AgentSessionEvent when someone
// mentions @ThumbGate or delegates an issue to it. We verify the Linear-Signature header,
// then post a short, honest reply as an agent activity. Linear needs a 200 within 5 seconds.
// Env: LINEAR_WEBHOOK_SECRET, LINEAR_CLIENT_ID, LINEAR_CLIENT_SECRET (OAuth app, client-credentials grant).
import { createHmac } from 'node:crypto';
import { safeEqual } from './lib/wa.mjs';

const MAX_AGE_MS = 60_000;

export function verifyLinear(signature, rawBody, secret, now = Date.now()) {
  if (!signature || !secret) return false;
  const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
  if (!safeEqual(signature, expected)) return false;
  try {
    const ts = Number(JSON.parse(rawBody).webhookTimestamp);
    return Number.isFinite(ts) && Math.abs(now - ts) <= MAX_AGE_MS;
  } catch {
    return false;
  }
}

// Plain text only: ThumbGate checks agent actions, it does not edit the issue.
export function buildReply(payload) {
  const issue = payload?.agentSession?.issue;
  const ref = issue?.identifier ? `${issue.identifier}${issue.title ? ` ("${String(issue.title).slice(0, 80)}")` : ''}` : 'this issue';
  return [
    `ThumbGate here. I don't write code. I check what your AI coding agent is about to do and block repeats of mistakes you gave a thumbs-down.`,
    ``,
    `To work on ${ref} with your saved rules in force, start it from Linear's Work on issue menu:`,
    ``,
    '1. One time, in your repo: `npx thumbgate linear install` (adds ThumbGate as a Custom script).',
    `2. In Linear, open the issue, choose Work on issue, then Custom script, then ThumbGate.`,
    ``,
    `It starts your coding agent on the issue with the matching lessons loaded, and the gate explains any action it blocks. Docs: https://thumbgate.ai/guide`,
  ].join('\n');
}

async function token(fetchImpl) {
  const res = await fetchImpl('https://api.linear.app/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: process.env.LINEAR_CLIENT_ID || '',
      client_secret: process.env.LINEAR_CLIENT_SECRET || '',
      scope: 'read,write,app:assignable,app:mentionable',
      actor: 'app',
    }),
  });
  const data = await res.json().catch(() => ({}));
  return res.ok ? data.access_token : null;
}

export async function postActivity(agentSessionId, content, fetchImpl = fetch) {
  const access = await token(fetchImpl);
  if (!access) return { ok: false, error: 'no token' };
  const res = await fetchImpl('https://api.linear.app/graphql', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${access}` },
    body: JSON.stringify({
      query: 'mutation($input: AgentActivityCreateInput!){agentActivityCreate(input:$input){success}}',
      variables: { input: { agentSessionId, content } },
    }),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: Boolean(data?.data?.agentActivityCreate?.success), error: data?.errors?.[0]?.message };
}

export default async (req) => {
  if (req.method !== 'POST') return new Response('POST only', { status: 405 });
  const raw = await req.text();
  if (!verifyLinear(req.headers.get('linear-signature'), raw, process.env.LINEAR_WEBHOOK_SECRET)) {
    return new Response('unauthorized', { status: 401 });
  }
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return new Response('bad json', { status: 400 });
  }
  const id = payload?.agentSession?.id;
  if (payload.type === 'AgentSessionEvent' && id && (payload.action === 'created' || payload.action === 'prompted')) {
    const out = await postActivity(id, { type: 'response', body: buildReply(payload) });
    if (!out.ok) {
      // Non-200 makes Linear retry the delivery instead of losing the reply.
      console.log('linear-agent: reply failed', out.error);
      return new Response('reply failed', { status: 500 });
    }
  }
  return new Response('ok', { status: 200 });
};

export const config = { path: '/hooks/linear-agent' };
