// WhatsApp-only agents (Caddy, tinyNature, Eden...) -> Slack #team-thumbgate.
// Blueticks POSTs a signed webhook for each incoming WhatsApp message; only
// chats listed in WA_AGENTS are relayed, so no other chat can leak into Slack.
import { agentByChat, parseAgents, slackSafe, verifyBlueticks } from './lib/wa.mjs';

// Blueticks documents the chat as data.from._serialized or
// data.id.remote._serialized; the MCP docs call it chatId. Accept all three.
export function chatOf(d) {
  const pick = (v) => (typeof v === 'string' ? v : v?._serialized);
  return pick(d.chatId) || pick(d.from) || pick(d.id?.remote) || '';
}

export function formatMessage(event, agents) {
  const d = event?.data || event;
  if (!d || d.fromMe || !d.body) return null;
  const agent = agentByChat(agents, chatOf(d));
  if (!agent) return null;
  return `:speech_balloon: *${agent.name}* (WhatsApp): ${slackSafe(d.body)}`;
}

export default async (req) => {
  if (req.method !== 'POST') return new Response('POST only', { status: 405 });
  const body = await req.text();
  const sig = req.headers.get('x-blueticks-signature');
  if (!verifyBlueticks(sig, body, process.env.BLUETICKS_WEBHOOK_SECRET)) {
    return new Response('bad signature', { status: 401 });
  }
  let event;
  try {
    event = JSON.parse(body);
  } catch {
    return new Response('bad json', { status: 400 });
  }
  const text = formatMessage(event, parseAgents(process.env.WA_AGENTS));
  if (!text) return new Response('ignored', { status: 202 });
  const hook = process.env.SLACK_TEAM_WEBHOOK_URL;
  if (!hook) return new Response('slack not configured', { status: 500 });
  const res = await fetch(hook, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text, unfurl_links: false, unfurl_media: false }),
  });
  return new Response(res.ok ? 'sent' : `slack ${res.status}`, { status: res.ok ? 200 : 502 });
};

export const config = { path: '/hooks/whatsapp-in' };
