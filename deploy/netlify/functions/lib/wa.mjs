// Shared request-signing helpers for the Netlify functions.
import { createHmac, timingSafeEqual } from 'node:crypto';

export function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

export function slackSafe(text, max = 1500) {
  const line = String(text || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

export function verifySlack(signature, timestamp, rawBody, secret, now = Date.now()) {
  if (!signature || !timestamp || !secret) return false;
  if (Math.abs(now / 1000 - Number(timestamp)) > 300) return false;
  const expected = `v0=${createHmac('sha256', secret).update(`v0:${timestamp}:${rawBody}`).digest('hex')}`;
  return safeEqual(signature, expected);
}
