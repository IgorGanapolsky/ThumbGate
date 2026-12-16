'use strict';

/**
 * override-session.js: one-time browser tokens and person sessions for the override page.
 *
 * `thumbgate dashboard --open` calls issueLaunchToken(). The raw token goes only into the URL passed to the browser
 * launcher (open / xdg-open); the state file keeps its SHA-256 hash, so reading the file gives no usable token.
 * The browser opens /override?t=<token>. redeemLaunchToken() accepts it once, within 10 minutes, and returns a new
 * session secret that the server sets as an HttpOnly, SameSite=Strict cookie (8 hours). Actions need that cookie.
 *
 * Residual exposure, stated plainly: while the launcher runs, the URL is an argument of a short-lived process on the
 * same machine, and a same-user agent that inspects process arguments or drives the browser is outside what this
 * check can stop. It does keep the token out of the command output the agent reads.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { stateDir } = require('./admin-override-dashboard');

const TOKEN_TTL_MS = 10 * 60 * 1000;
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const COOKIE = 'tg_override_session';

const hash = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const storePath = (env = process.env) => path.join(stateDir(env), 'override-sessions.json');

function read(env) {
  try {
    const d = JSON.parse(fs.readFileSync(storePath(env), 'utf8'));
    return { tokens: Array.isArray(d.tokens) ? d.tokens : [], sessions: Array.isArray(d.sessions) ? d.sessions : [] };
  } catch { return { tokens: [], sessions: [] }; }
}
function write(env, d) {
  const file = storePath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(d, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}
function prune(d, now) {
  d.tokens = d.tokens.filter((t) => t && !t.usedAt && Date.parse(t.expiresAt) > now);
  d.sessions = d.sessions.filter((s) => s && Date.parse(s.expiresAt) > now);
  return d;
}

function issueLaunchToken({ env = process.env, now = Date.now() } = {}) {
  const token = crypto.randomBytes(32).toString('base64url');
  const d = prune(read(env), now);
  d.tokens.push({ hash: hash(token), createdAt: new Date(now).toISOString(), expiresAt: new Date(now + TOKEN_TTL_MS).toISOString() });
  write(env, d);
  return token;
}

/** One use only. Returns a session secret, or null. */
function redeemLaunchToken(token, { env = process.env, now = Date.now() } = {}) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{40,64}$/.test(token)) return null;
  const d = read(env);
  const h = hash(token);
  const hit = d.tokens.find((t) => t && t.hash === h && !t.usedAt && Date.parse(t.expiresAt) > now);
  if (!hit) return null;
  hit.usedAt = new Date(now).toISOString();
  const secret = crypto.randomBytes(32).toString('base64url');
  d.sessions.push({ hash: hash(secret), createdAt: new Date(now).toISOString(), expiresAt: new Date(now + SESSION_TTL_MS).toISOString() });
  prune(d, now);
  // Keep the used marker until the token would have expired, so a replay inside its window is still refused.
  d.tokens.push(hit);
  write(env, d);
  return secret;
}

function sessionValid(secret, { env = process.env, now = Date.now() } = {}) {
  if (typeof secret !== 'string' || !secret) return false;
  const h = hash(secret);
  return read(env).sessions.some((s) => s && s.hash === h && Date.parse(s.expiresAt) > now);
}

function cookieValue(cookieHeader, name = COOKIE) {
  for (const part of String(cookieHeader || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return '';
}

module.exports = { issueLaunchToken, redeemLaunchToken, sessionValid, cookieValue, storePath, COOKIE, TOKEN_TTL_MS, SESSION_TTL_MS };
