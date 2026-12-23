'use strict';

/**
 * checkout-human-gate.js: decides whether a request may open a Stripe Checkout
 * Session. A session is created only for a POST that carries a short-lived,
 * single-use token fetched by page JS after a trusted pointer or keyboard
 * event, from a browser-class user agent, with at most 2 admissions per IP per
 * minute and a site-wide ceiling. Spec: docs/designs/2026-11-18-human-click-checkout.md.
 *
 * What this does not stop: a script that rotates IPs and calls the token
 * endpoint itself. The ceiling bounds that, it does not prevent it.
 */

const crypto = require('node:crypto');
const net = require('node:net');
const { classifyRequester } = require('./bot-detection');

const TOKEN_TTL_MS = 120 * 1000;
const BURST_MAX = 2;
const BURST_WINDOW_MS = 60 * 1000;
const BURST_MAX_KEYS = 5000;
const GLOBAL_MAX = 60;
const GLOBAL_WINDOW_MS = 60 * 60 * 1000;
const META_VALUE_MAX = 200;
const BUTTON_ID_PATTERN = /^[A-Za-z0-9_:.-]{1,80}$/;
const LANDING_PATH_PATTERN = /^\/[A-Za-z0-9/_.~%-]{0,199}$/;

function headerValue(headers, name) {
  const value = headers && headers[name];
  if (Array.isArray(value)) return value.join(',');
  return typeof value === 'string' ? value : '';
}

function shortHash(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('base64url').slice(0, 22);
}

// The visitor address Cloudflare reports, or ''. Anyone can send cf-connecting-ip (a Worker can even send it from a
// Cloudflare address), so it counts only next to the key our own Cloudflare zone adds. Unset, it is always ignored.
function edgeClientIp(headers = {}, env = process.env) {
  const key = headerValue(headers, 'x-thumbgate-edge-key');
  if (!key || crypto.createHash('sha256').update(key).digest('hex') !== (env && env.THUMBGATE_EDGE_KEY_SHA256)) return '';
  const ip = headerValue(headers, 'cf-connecting-ip').trim();
  return net.isIP(ip) ? ip : '';
}

// Same trust rule the intake alert limiter uses (buildIntakeAlertRateLimitKey in
// src/api/server.js): behind Railway, x-real-ip is overwritten at the ingress and
// can be trusted; anywhere else every forwarding header is caller controlled and
// is ignored. x-forwarded-for is never used; cf-connecting-ip only through edgeClientIp.
function clientIpKey(headers = {}, remoteAddress = '', env = process.env) {
  const behindRailway = Boolean(env && (env.RAILWAY_ENVIRONMENT_ID || env.RAILWAY_PROJECT_ID));
  const realIp = headerValue(headers, 'x-real-ip').trim();
  if (behindRailway && /^[0-9a-f:.]{3,64}$/i.test(realIp)) return edgeClientIp(headers, env) || realIp;
  return String(remoteAddress || '').trim() || 'no-ip';
}

function classifyUserAgentClass(headers = {}) {
  if (!headerValue(headers, 'user-agent').trim()) return 'unknown';
  return classifyRequester(headers).isBot ? 'bot' : 'browser';
}

// --- Visit facts ---
// Five words about how a click was made, kept only with the checkout in Stripe. Tag only: admission never reads them.
// Spec: docs/designs/2026-12-23-checkout-visit-facts.md. Any fact can also be "unknown" or "not_recorded" (GPC/DNT).
const VISIT_FACTS = {
  visitAutomated: ['yes', 'no'],
  visitHeadless: ['yes', 'no'],
  visitAgent: ['none', 'openai', 'google', 'other'],
  visitFromSite: ['yes', 'no'],
  visitSecondsToClick: ['under_2', '2_to_10', '10_to_60', '60_to_600', 'over_600'],
};
const visitWords = (key) => [...VISIT_FACTS[key], 'unknown', 'not_recorded'];
const allVisitFacts = (word) => Object.fromEntries(Object.keys(VISIT_FACTS).map((key) => [key, word]));

function optedOut(headers) {
  return headerValue(headers, 'sec-gpc').trim() === '1' || headerValue(headers, 'dnt').trim() === '1';
}

function secondsBand(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return 'unknown';
  const band = [2, 10, 60, 600].findIndex((limit) => seconds < limit);
  return VISIT_FACTS.visitSecondsToClick[band === -1 ? 4 : band];
}

// Which AI company's agent signed the request (Web Bot Auth headers). A claim: the signature is not checked.
function signedAgent(headers) {
  const raw = headerValue(headers, 'signature-agent').trim();
  if (!raw || !headerValue(headers, 'signature') || !headerValue(headers, 'signature-input')) return 'none';
  const name = (/"([^"]*)"/.exec(raw) || [null, raw])[1];
  try {
    const host = new URL(/^[a-z]+:\/\//i.test(name) ? name : `https://${name}`).hostname;
    if (host === 'chatgpt.com' || host.endsWith('.chatgpt.com')) return 'openai';
    return host === 'agent.bot.goog' ? 'google' : 'other';
  } catch {
    return 'other';
  }
}

function readVisitFacts({ headers = {}, visit = null } = {}) {
  try {
    const page = visit && typeof visit === 'object' && !Array.isArray(visit) ? visit : {};
    if (optedOut(headers) || page.optOut === true) return allVisitFacts('not_recorded');
    const yesNo = (value) => (typeof value === 'boolean' ? (value ? 'yes' : 'no') : 'unknown');
    const brands = headerValue(headers, 'sec-ch-ua');
    return {
      visitAutomated: yesNo(page.automated),
      visitHeadless: brands ? yesNo(/headless/i.test(brands)) : 'unknown',
      visitAgent: signedAgent(headers),
      visitFromSite: yesNo(page.fromSite),
      visitSecondsToClick: secondsBand(page.seconds),
    };
  } catch {
    return allVisitFacts('unknown');
  }
}

function createTokenService({ secret, now = Date.now, ttlMs = TOKEN_TTL_MS } = {}) {
  if (!secret) throw new Error('createTokenService needs a signing value');
  const used = new Map();
  // The page and other companies' scripts can read a token's claims, so the facts are encrypted: five digits, always
  // the same length. The iv is the token's own random nonce, and sign() covers the result.
  const visitKey = crypto.createHmac('sha256', secret).update('checkout-visit-facts-v1').digest();
  const visitIv = (nonce) => Buffer.concat([Buffer.from(nonce, 'base64url'), Buffer.alloc(4)]);

  function sealVisitFacts(facts, nonce) {
    const digits = Object.keys(VISIT_FACTS).map((key) => {
      const words = visitWords(key);
      return words.indexOf(words.includes(facts[key]) ? facts[key] : 'unknown');
    }).join('');
    const cipher = crypto.createCipheriv('aes-256-ctr', visitKey, visitIv(nonce));
    return Buffer.concat([cipher.update(digits, 'latin1'), cipher.final()]).toString('base64url');
  }
  // The five digits, or '' when there are none or they cannot be read.
  function openVisitFacts(claims) {
    try {
      const decipher = crypto.createDecipheriv('aes-256-ctr', visitKey, visitIv(claims.n));
      const digits = Buffer.concat([decipher.update(Buffer.from(claims.vf, 'base64url')), decipher.final()]).toString('latin1');
      return /^\d{5}$/.test(digits) ? digits : '';
    } catch {
      return '';
    }
  }

  function sign(payload) {
    return crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  }
  function prune(at) {
    for (const [nonce, expiresAt] of used) {
      if (expiresAt > at) break;
      used.delete(nonce);
    }
  }

  function issue({ ipKey, userAgent, buttonId, landingPage, visitFacts }) {
    const at = now();
    const claims = {
      iat: at,
      exp: at + ttlMs,
      ip: shortHash(ipKey),
      ua: shortHash(userAgent),
      btn: String(buttonId || '').slice(0, META_VALUE_MAX),
      lp: String(landingPage || '').slice(0, META_VALUE_MAX),
      n: crypto.randomBytes(12).toString('base64url'),
    };
    if (visitFacts) claims.vf = sealVisitFacts(visitFacts, claims.n);
    const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
    return `${payload}.${sign(payload)}`;
  }

  // consume=false lets the caller check other limits first and burn the token last.
  function verify(token, { userAgent } = {}, { consume = true } = {}) {
    if (!token || typeof token !== 'string') return { ok: false, reason: 'missing' };
    const parts = token.split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) return { ok: false, reason: 'malformed' };
    const expected = Buffer.from(sign(parts[0]));
    const given = Buffer.from(parts[1]);
    if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) {
      return { ok: false, reason: 'bad_signature' };
    }
    let claims;
    try {
      claims = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    } catch {
      return { ok: false, reason: 'malformed' };
    }
    const at = now();
    if (!claims || typeof claims.exp !== 'number' || claims.exp < at) return { ok: false, reason: 'expired' };
    // Not bound to the IP: the token fetch and the checkout POST can leave from different addresses (IPv4/IPv6
    // dual stack, wifi to cellular, carrier NAT), which sent real buyers back to the page with "connection changed".
    // The per-IP burst limit and site ceiling in admit() still use the POST's own address.
    if (claims.ua !== shortHash(userAgent)) return { ok: false, reason: 'ua_mismatch' };
    prune(at);
    if (used.has(claims.n)) return { ok: false, reason: 'replayed' };
    if (consume) used.set(claims.n, claims.exp);
    return { ok: true, claims };
  }

  function consume(claims) {
    if (claims && claims.n) used.set(claims.n, claims.exp);
  }

  return { issue, verify, consume, openVisitFacts };
}

function createBurstLimiter({ max = BURST_MAX, windowMs = BURST_WINDOW_MS, maxKeys = BURST_MAX_KEYS } = {}) {
  const hits = new Map();
  function recent(key, at) {
    return (hits.get(key) || []).filter((stamp) => at - stamp <= windowMs);
  }
  return {
    wouldAdmit(key, at = Date.now()) {
      return recent(key, at).length < max;
    },
    // Records an admission and returns true, or returns false without recording
    // when the key already used its allowance inside the window.
    admit(key, at = Date.now()) {
      const live = recent(key, at);
      if (live.length >= max) {
        hits.set(key, live);
        return false;
      }
      live.push(at);
      hits.delete(key);
      hits.set(key, live);
      while (hits.size > maxKeys) hits.delete(hits.keys().next().value);
      return true;
    },
    size() {
      return hits.size;
    },
  };
}

function cleanReferrer(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  let cut = text;
  try {
    const url = new URL(text);
    cut = `${url.origin}${url.pathname}`;
  } catch {
    cut = text.split(/[?#]/)[0];
  }
  return cut.slice(0, META_VALUE_MAX);
}

// landingPage and buttonId come from the browser, so they are recorded as
// untrusted: only values shaped like a path or an id are kept.
function cleanLandingPage(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  let path = text;
  try {
    path = new URL(text, 'https://thumbgate.invalid').pathname;
  } catch {
    path = text.split(/[?#]/)[0];
  }
  return LANDING_PATH_PATTERN.test(path) ? path : '';
}

function cleanButtonId(raw) {
  const text = String(raw || '').trim();
  return BUTTON_ID_PATTERN.test(text) ? text : '';
}

// Which known non-human network a click came from. Tag only: the gate never refuses a click for it.
//   internal  the owner's own address(es), from THUMBGATE_INTERNAL_IPS (exact IPv4 or CIDR, comma separated)
//   agent     a published AI-agent range
//   datacenter a cloud block that produced an observed burst of clicks
//   unknown   a valid IPv4 that matched none of the above ("no known non-human range matched", not "a person")
//   unparsed  not a dotted IPv4 (IPv6, no-ip, host:port, malformed): nothing can be said about it
// Ranges are cited, dated and narrow on purpose. Add one only after seeing a burst from it.
const IP_RANGES = [
  { cidr: '160.79.104.0/21', class: 'agent', source: 'https://docs.claude.com/en/api/ip-addresses', asOf: '2026-12-21' },
  { cidr: '20.14.0.0/16', class: 'datacenter', source: 'Microsoft Azure IP Ranges and Service Tags; Dec 18 2026 burst of 6 clicks', asOf: '2026-12-21' },
];

function parseIpv4(text) {
  const parts = String(text).split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value;
}

function parseCidr(text) {
  const [addr, bits, extra] = String(text).split('/');
  if (extra !== undefined) return null;
  const base = parseIpv4(addr.trim());
  if (base === null) return null;
  if (bits === undefined) return { base, mask: 0xffffffff };
  if (!/^\d{1,2}$/.test(bits.trim())) return null;
  const n = Number(bits);
  if (n > 32) return null;
  // A 32-bit shift by 32 is a no-op in JavaScript, so /0 is spelled out.
  const mask = n === 0 ? 0 : (0xffffffff << (32 - n)) >>> 0;
  return { base, mask };
}

function inRange(ip, cidr) {
  const range = parseCidr(cidr);
  return Boolean(range) && ((ip & range.mask) >>> 0) === ((range.base & range.mask) >>> 0);
}

function classifyIp(ip, { env = process.env } = {}) {
  try {
    const text = String(ip == null ? '' : ip).trim().replace(/^::ffff:/i, '');
    const value = parseIpv4(text);
    if (value === null) return 'unparsed';
    const owned = String((env && env.THUMBGATE_INTERNAL_IPS) || '').split(',').map((entry) => entry.trim()).filter(Boolean);
    if (owned.some((entry) => inRange(value, entry))) return 'internal';
    const hit = IP_RANGES.find((range) => inRange(value, range.cidr));
    return hit ? hit.class : 'unknown';
  } catch {
    return 'unparsed';
  }
}

// Goes through module.exports so a test can replace classifyIp; a classifier bug must never break checkout.
function safeIpClass(ipKey, env) {
  try {
    return module.exports.classifyIp(ipKey, { env });
  } catch {
    return 'unparsed';
  }
}

// Always returns the five keys; a missing or invalid value is the word "unknown", except ipClass, which is "unparsed".
function buildClickMetadata({ headers = {}, claims = null, ipKey = '', env = process.env } = {}) {
  return {
    landingPage: cleanLandingPage(claims && claims.lp) || 'unknown',
    referrer: cleanReferrer(headerValue(headers, 'referer') || headerValue(headers, 'referrer')) || 'unknown',
    uaClass: classifyUserAgentClass(headers),
    buttonId: cleanButtonId(claims && claims.btn) || 'unknown',
    ipClass: safeIpClass(ipKey, env),
  };
}

function createHumanGate({
  secret,
  now = Date.now,
  ttlMs,
  max,
  windowMs,
  globalMax = GLOBAL_MAX,
  globalWindowMs = GLOBAL_WINDOW_MS,
  env = process.env,
} = {}) {
  const tokens = createTokenService({ secret, now, ttlMs });
  const limiter = createBurstLimiter({ max, windowMs });
  const ceiling = createBurstLimiter({ max: globalMax, windowMs: globalWindowMs, maxKeys: 1 });

  function visitFactsFrom(claims, headers) {
    if (optedOut(headers)) return allVisitFacts('not_recorded');
    const digits = tokens.openVisitFacts(claims);
    return Object.fromEntries(Object.keys(VISIT_FACTS).map((key, i) => [key, visitWords(key)[digits[i]] || 'unknown']));
  }

  // Gives a token only to a browser-class user agent.
  function issueToken({ headers = {}, remoteAddress = '', buttonId = '', landingPage = '', visit = null } = {}) {
    if (classifyUserAgentClass(headers) !== 'browser') return null;
    return tokens.issue({
      ipKey: clientIpKey(headers, remoteAddress, env),
      userAgent: headerValue(headers, 'user-agent'),
      buttonId,
      landingPage,
      visitFacts: readVisitFacts({ headers, visit }),
    });
  }

  function admit({ method, headers = {}, remoteAddress = '', token } = {}) {
    const refuse = (status, reason) => ({ ok: false, status, reason });
    if (String(method || '').toUpperCase() !== 'POST') return refuse(405, 'method_not_post');
    const uaClass = classifyUserAgentClass(headers);
    if (uaClass !== 'browser') return refuse(403, `ua_${uaClass}`);
    const ipKey = clientIpKey(headers, remoteAddress, env);
    const checked = tokens.verify(token, { userAgent: headerValue(headers, 'user-agent') }, { consume: false });
    if (!checked.ok) return refuse(403, `token_${checked.reason}`);
    const at = now();
    if (!limiter.wouldAdmit(ipKey, at)) return refuse(429, 'burst_limit');
    if (!ceiling.wouldAdmit('all', at)) return refuse(429, 'global_ceiling');
    limiter.admit(ipKey, at);
    ceiling.admit('all', at);
    tokens.consume(checked.claims);
    return {
      ok: true,
      status: 200,
      reason: null,
      humanClick: {
        admitted: true,
        metadata: buildClickMetadata({ headers, claims: checked.claims, ipKey, env }),
        visitFacts: visitFactsFrom(checked.claims, headers),
      },
    };
  }

  return { issueToken, admit, tokens, limiter, ceiling };
}

module.exports = {
  TOKEN_TTL_MS,
  BURST_MAX,
  BURST_WINDOW_MS,
  GLOBAL_MAX,
  clientIpKey,
  edgeClientIp,
  classifyUserAgentClass,
  createTokenService,
  createBurstLimiter,
  buildClickMetadata,
  readVisitFacts,
  classifyIp,
  createHumanGate,
};
