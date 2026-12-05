// Slack -> WhatsApp-only agents. Two ways in:
//  1. the /wa slash command in #team-thumbgate ("/wa caddy do X"), verified
//     with the Slack signing secret;
//  2. a Slack-side agent POSTs JSON {agent, text} with Authorization: Bearer
//     WA_RELAY_TOKEN.
// The message goes out through the Blueticks API from Igor's own number.
import { parseAgents, parseCommand, safeEqual, verifySlack, agentByName } from './lib/wa.mjs';

// Documented endpoint: POST /v1/scheduled-messages/{chatId}; no send_at sends now.
const BLUETICKS = 'https://api.blueticks.co/v1/scheduled-messages';

export async function sendWhatsApp(agent, text) {
  const key = process.env.BLUETICKS_API_KEY;
  if (!key) return { ok: false, error: 'BLUETICKS_API_KEY missing' };
  const res = await fetch(`${BLUETICKS}/${encodeURIComponent(`+${agent.number}`)}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'text', text }),
  });
  return res.ok ? { ok: true } : { ok: false, error: `blueticks ${res.status}` };
}

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });

export default async (req) => {
  if (req.method !== 'POST') return new Response('POST only', { status: 405 });
  const agents = parseAgents(process.env.WA_AGENTS);
  const body = await req.text();
  const bearer = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  let parsed;
  let via;
  if (bearer && process.env.WA_RELAY_TOKEN && safeEqual(bearer, process.env.WA_RELAY_TOKEN)) {
    let payload;
    try {
      payload = JSON.parse(body);
    } catch {
      return json({ error: 'bad json' }, 400);
    }
    const agent = agentByName(agents, payload.agent);
    parsed = agent && payload.text ? { agent, text: String(payload.text) } : null;
    via = 'agent';
  } else if (verifySlack(req.headers.get('x-slack-signature'), req.headers.get('x-slack-request-timestamp'), body, process.env.SLACK_SIGNING_SECRET)) {
    parsed = parseCommand(new URLSearchParams(body).get('text'), agents);
    via = 'slash';
  } else {
    return new Response('unauthorized', { status: 401 });
  }
  if (!parsed) {
    const names = agents.map((a) => a.name).join(', ');
    return via === 'slash'
      ? json({ response_type: 'ephemeral', text: `Usage: /wa <agent> <message>. Agents: ${names}` })
      : json({ error: `unknown agent or empty text; agents: ${names}` }, 400);
  }
  const sent = await sendWhatsApp(parsed.agent, parsed.text);
  if (via === 'slash') {
    return json({
      response_type: 'in_channel',
      text: sent.ok ? `:outbox_tray: to *${parsed.agent.name}* (WhatsApp): ${parsed.text}` : `:x: could not reach ${parsed.agent.name}: ${sent.error}`,
    });
  }
  return json(sent, sent.ok ? 200 : 502);
};

export const config = { path: '/hooks/whatsapp-out' };
