// Shared helpers for the WhatsApp <-> Slack bridge (free; runs on Netlify).
import { createHmac, timingSafeEqual } from 'node:crypto';

export function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

// WA_AGENTS is JSON like {"Caddy":"16462340656","tinyNature":"14242421336"}.
export function parseAgents(raw) {
  try {
    const obj = JSON.parse(raw || '{}');
    return Object.entries(obj).map(([name, number]) => ({ name, number: String(number).replace(/\D/g, '') }));
  } catch {
    return [];
  }
}

export function agentByChat(agents, chatId) {
  const digits = String(chatId || '').split('@')[0].replace(/\D/g, '');
  return agents.find((a) => a.number && a.number === digits) || null;
}

export function agentByName(agents, name) {
  const wanted = String(name || '').trim().toLowerCase();
  return agents.find((a) => a.name.toLowerCase() === wanted) || null;
}

export function slackSafe(text, max = 1500) {
  const line = String(text || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

export function verifyBlueticks(header, rawBody, secret) {
  if (!header || !secret) return false;
  const expected = `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;
  return safeEqual(header, expected);
}

export function verifySlack(signature, timestamp, rawBody, secret, now = Date.now()) {
  if (!signature || !timestamp || !secret) return false;
  if (Math.abs(now / 1000 - Number(timestamp)) > 300) return false;
  const expected = `v0=${createHmac('sha256', secret).update(`v0:${timestamp}:${rawBody}`).digest('hex')}`;
  return safeEqual(signature, expected);
}

// "caddy: do the thing" or "caddy do the thing" -> { agent, text }
export function parseCommand(input, agents) {
  const m = String(input || '').trim().match(/^@?([A-Za-z][\w-]*)\s*[:\-]?\s*([\s\S]+)$/);
  if (!m) return null;
  const agent = agentByName(agents, m[1]);
  return agent && m[2].trim() ? { agent, text: m[2].trim() } : null;
}
