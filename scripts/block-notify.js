'use strict';

// block-notify — push new blocks to a chat or ticket webhook, once each.
// `npx thumbgate blocks --notify [--since=1d] [--dry-run]`
//
// Idea taken (7 Dec 2026) from the way security-review tools tell a team about a new finding the moment it
// appears instead of waiting for someone to open a report. Off unless THUMBGATE_BLOCK_WEBHOOK is set to an
// incoming webhook URL (Slack, Discord and Teams all give these for free; any other URL gets {title, message}).
//
// Rules this file keeps:
//   - Never runs inside the gate hook. It is a command you run (or schedule) on top of the audit trail.
//   - Sends gate ids, tool names, counts and outcomes only. It does not send the blocked command or path,
//     which can hold a secret.
//   - Each block is sent once: a cursor file next to the audit trail moves forward only after a successful send.
//   - The URL is a secret. It is never printed, logged or put in an error message.
//   - A block is "open" while it held, and "closed" once it was overridden or the call re-ran and was allowed.

const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');

const CURSOR_FILE = 'block-notify-cursor.json';
const MAX_GATES = 10;

function webhookUrlFrom(env = process.env) {
  const raw = String((env && env.THUMBGATE_BLOCK_WEBHOOK) || '').trim();
  if (!raw) return null;
  let url;
  try { url = new URL(raw); } catch { return null; }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol === 'https:' || (url.protocol === 'http:' && local)) return raw;
  return null;
}

function platformOf(rawUrl) {
  let url;
  try { url = new URL(rawUrl); } catch { return 'generic'; }
  const host = url.hostname.toLowerCase();
  if (host === 'hooks.slack.com') return 'slack';
  if ((host === 'discord.com' || host === 'discordapp.com') && url.pathname.startsWith('/api/webhooks/')) return 'discord';
  if (host === 'events.pagerduty.com' && url.pathname.startsWith('/v2/enqueue')) return 'pagerduty';
  if (host.endsWith('.webhook.office.com') || host === 'outlook.office.com') return 'teams';
  return 'generic';
}

// Small self-contained sender: the package ships this file alone (scripts/webhook-delivery.js is a dev surface).
function payloadFor(platform, title, message, routingKey) {
  // PagerDuty Events API v2: the URL is https://events.pagerduty.com/v2/enqueue and the integration key goes in the body.
  if (platform === 'pagerduty') {
    return { routing_key: routingKey, event_action: 'trigger', payload: { summary: title, source: 'thumbgate', severity: 'error', component: 'gate', custom_details: { message } } };
  }
  if (platform === 'slack') return { text: `*${title}*\n${message}` };
  if (platform === 'discord') return { embeds: [{ title, description: message.slice(0, 4096), color: 0x0076d7 }] };
  if (platform === 'teams') return { '@type': 'MessageCard', '@context': 'http://schema.org/extensions', summary: title, title, text: message };
  return { title, message };
}

function postJson(rawUrl, payload, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const url = new URL(rawUrl);
    const body = JSON.stringify(payload);
    const req = (url.protocol === 'https:' ? https : http).request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      timeout: timeoutMs,
    }, (res) => {
      res.resume();
      res.on('end', () => {
        const status = Number(res.statusCode || 0);
        if (status >= 200 && status < 300) { resolve({ status }); return; }
        const err = new Error('webhook rejected');
        err.status = status;
        reject(err);
      });
    });
    req.on('error', (e) => { const err = new Error('webhook unreachable'); err.code = e && e.code; reject(err); });
    req.on('timeout', () => { req.destroy(); const err = new Error('webhook timeout'); err.code = 'ETIMEDOUT'; reject(err); });
    req.write(body);
    req.end();
  });
}

async function deliver(platform, url, title, message, env = process.env) {
  const routingKey = String((env && env.THUMBGATE_PAGERDUTY_ROUTING_KEY) || '').trim();
  if (platform === 'pagerduty' && !routingKey) {
    const err = new Error('pagerduty routing key missing');
    err.code = 'NO_ROUTING_KEY';
    throw err;
  }
  return postJson(url, payloadFor(platform, title, message, routingKey));
}

function cursorPath(dir) { return path.join(dir, CURSOR_FILE); }

function readCursor(dir) {
  try {
    const n = Number(JSON.parse(fs.readFileSync(cursorPath(dir), 'utf8')).lastAt);
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch { return 0; }
}

function writeCursor(dir, lastAt) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(cursorPath(dir), `${JSON.stringify({ lastAt })}\n`);
}

/** Blocks that started after the cursor, oldest first. */
function newBlocks(report, cursorMs) {
  return (report.blocks || []).filter((b) => Date.parse(b.at) > cursorMs);
}

function buildMessage(blocks, { now = Date.now() } = {}) {
  const byGate = new Map();
  for (const b of blocks) {
    const g = byGate.get(b.gateId) || { gateId: b.gateId, tools: new Set(), open: 0, closed: 0 };
    if (b.toolName) g.tools.add(b.toolName);
    if (b.outcome === 'held') g.open += 1; else g.closed += 1;
    byGate.set(b.gateId, g);
  }
  const gates = [...byGate.values()].sort((a, b) => (b.open + b.closed) - (a.open + a.closed));
  const open = blocks.filter((b) => b.outcome === 'held').length;
  const title = `ThumbGate blocked ${blocks.length} call${blocks.length === 1 ? '' : 's'}`;
  const lines = gates.slice(0, MAX_GATES).map((g) => {
    const tools = g.tools.size ? ` on ${[...g.tools].slice(0, 3).join(', ')}` : '';
    return `- ${g.gateId}${tools}: ${g.open} open, ${g.closed} closed`;
  });
  if (gates.length > MAX_GATES) lines.push(`- and ${gates.length - MAX_GATES} more gates`);
  lines.push(`${open} still open (the block held). Open means nobody overrode it and the call was not re-run and allowed.`);
  lines.push('Details on the machine that blocked them: npx thumbgate blocks, npx thumbgate why-blocked.');
  return { title, message: lines.join('\n'), count: blocks.length, open };
}

/**
 * @param {object} opts
 * @param {object} opts.report buildBlockReport() result (needs .stores[0] for the cursor and .blocks)
 * @param {boolean} [opts.dryRun] print instead of sending; the cursor does not move
 * @param {object} [opts.deps] { deliver } for tests
 */
async function notifyNewBlocks({ report, env = process.env, dryRun = false, deps = {}, now = Date.now() }) {
  const url = webhookUrlFrom(env);
  if (!url) return { sent: false, reason: 'THUMBGATE_BLOCK_WEBHOOK is not set to an https URL', count: 0 };
  const dir = (report.stores && report.stores[0]) || null;
  if (!dir) return { sent: false, reason: 'no local store to keep the cursor in', count: 0 };
  const fresh = newBlocks(report, readCursor(dir));
  if (!fresh.length) return { sent: false, reason: 'no new blocks since the last notification', count: 0 };
  const msg = buildMessage(fresh, { now });
  if (dryRun) return { sent: false, dryRun: true, platform: platformOf(url), ...msg };
  const send = deps.deliver || deliver;
  try {
    await send(platformOf(url), url, msg.title, msg.message, env);
  } catch (err) {
    // The error text can echo the request; keep only the HTTP status or a short code.
    const why = err && err.status ? `HTTP ${err.status}` : (err && err.code) || 'delivery failed';
    return { sent: false, reason: `webhook ${why}`, count: msg.count };
  }
  writeCursor(dir, Math.max(...fresh.map((b) => Date.parse(b.at))));
  return { sent: true, platform: platformOf(url), ...msg };
}

module.exports = { CURSOR_FILE, payloadFor, postJson, webhookUrlFrom, platformOf, readCursor, writeCursor, newBlocks, buildMessage, notifyNewBlocks };
