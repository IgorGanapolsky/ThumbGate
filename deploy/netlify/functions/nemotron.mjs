// Nemotron from Slack. Two ways in, both free-model only:
//  1. the /nemotron slash command, verified with the Slack signing secret
//     ("/nemotron explain this stack trace"); the answer replaces a "thinking" line in the thread;
//  2. a Slack-side agent POSTs JSON {prompt, model?} with Authorization: Bearer NEMOTRON_RELAY_TOKEN
//     and gets {reply}.
import { safeEqual, verifySlack, slackSafe } from './lib/wa.mjs';
import { askFreeThenNebius, logAttempt, makeLimiter, redact } from './lib/nemotron.mjs';

const allow = makeLimiter(20, 60_000);

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });

// Slack only accepts follow-ups on hooks.slack.com.
export function safeResponseUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.hostname === 'hooks.slack.com' ? u.href : null;
  } catch {
    return null;
  }
}

async function answerSlash(responseUrl, prompt) {
  const out = await askFreeThenNebius({ prompt, key: process.env.OPENROUTER_API_KEY, nebiusKey: process.env.NEBIUS_API_KEY });
  logAttempt('slack-command', out.ok ? 'ok' : 'failed', { status: out.status || 200 });
  const text = out.ok
    ? `:brain: *Nemotron* (${out.model})\n>${slackSafe(redact(prompt), 300)}\n${slackSafe(redact(out.reply || '(empty reply)'), 2800)}`
    : `:x: Nemotron could not answer: ${slackSafe(out.error, 200)}`;
  await fetch(responseUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ response_type: 'in_channel', replace_original: true, text }),
  });
}

export default async (req, context) => {
  if (req.method !== 'POST') return new Response('POST only', { status: 405 });
  const body = await req.text();
  const bearer = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  const token = process.env.NEMOTRON_RELAY_TOKEN;
  if (bearer && token && safeEqual(bearer, token)) {
    let payload;
    try {
      payload = JSON.parse(body);
    } catch {
      return json({ error: 'bad json' }, 400);
    }
    if (!allow()) {
      logAttempt('relay', 'rate_limited');
      return json({ error: 'rate limited, try again in a minute' }, 429);
    }
    const out = await askFreeThenNebius({ prompt: payload.prompt, model: payload.model, key: process.env.OPENROUTER_API_KEY, nebiusKey: process.env.NEBIUS_API_KEY });
    logAttempt('relay', out.ok ? 'ok' : 'failed', { status: out.status || 200 });
    return out.ok ? json({ model: out.model, reply: out.reply }) : json({ error: out.error }, out.status);
  }
  if (!verifySlack(req.headers.get('x-slack-signature'), req.headers.get('x-slack-request-timestamp'), body, process.env.SLACK_SIGNING_SECRET)) {
    logAttempt('slack-command', 'denied', { reason: 'bad signature' });
    return new Response('unauthorized', { status: 401 });
  }
  const form = new URLSearchParams(body);
  const prompt = (form.get('text') || '').trim();
  const responseUrl = safeResponseUrl(form.get('response_url'));
  if (!prompt || !responseUrl) {
    logAttempt('slack-command', 'denied', { reason: 'bad input' });
    return json({ response_type: 'ephemeral', text: 'Usage: /nemotron <question>. Free NVIDIA Nemotron model, 4000 characters max.' });
  }
  if (!allow()) {
    logAttempt('slack-command', 'rate_limited');
    return json({ response_type: 'ephemeral', text: 'Too many Nemotron requests this minute. Try again shortly.' });
  }
  const job = answerSlash(responseUrl, prompt).catch(() => {});
  if (context && typeof context.waitUntil === 'function') context.waitUntil(job);
  return json({ response_type: 'in_channel', text: `:hourglass_flowing_sand: Asking Nemotron: ${slackSafe(redact(prompt), 200)}` });
};

export const config = { path: '/hooks/nemotron' };
