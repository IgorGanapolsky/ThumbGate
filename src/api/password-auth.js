'use strict';

/**
 * Email and password accounts for thumbgate.ai, built only on node:crypto.
 *
 * - Passwords are stored as salted scrypt hashes (never the password), compared in constant time.
 * - A password can only be set from an emailed single-use link, so every account owns its address from the first
 *   day. Nobody can register an address they cannot read, and a typed address alone never signs anyone in.
 * - Links are random 256-bit values stored as SHA-256 hashes, expire (1 hour to reset, 24 hours to create) and
 *   work once. At most three links are open per address, and using one closes the rest.
 * - Repeated attempts are limited in memory by address and by network address.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const STORE_FILE = 'password-accounts.json';
const SCRYPT_PARAMS = { N: 32768, r: 8, p: 1, keylen: 64, maxmem: 64 * 1024 * 1024 };
const SCRYPT_PREFIX = 's1';
const TOKEN_TTL_MS = { signup: 24 * 60 * 60 * 1000, reset: 60 * 60 * 1000 };
const MAX_STORED_TOKENS = 5000;
const MAX_OPEN_LINKS = 3;
const MIN_PASSWORD_LENGTH = 10;
const MAX_PASSWORD_BYTES = 256;
const COMMON_PASSWORDS = new Set([
  'password', 'password1', 'password12', 'password123', 'passw0rd123', '1234567890', '12345678910', '0123456789',
  'qwertyuiop', 'qwerty12345', 'qwerty123456', 'iloveyou123', 'letmein1234', 'welcome1234', 'administrator',
  'thumbgate123', 'thumbgate1234', 'abcdefghij', 'abc1234567', 'changeme123',
]);
const EMAIL_PATTERN = /^[^\s@<>"',;:()[\]\\]{1,64}@[^\s@<>"',;:()[\]\\]{1,190}\.[^\s@<>"',;:()[\]\\.]{2,24}$/;

function normalizeEmail(raw) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!value || value.length > 254 || !EMAIL_PATTERN.test(value)) return '';
  const domain = value.slice(value.lastIndexOf('@') + 1);
  if (domain.startsWith('.') || domain.includes('..') || domain.startsWith('-')) return '';
  return value;
}

// Returns '' when the password is acceptable, otherwise one plain sentence saying what to change.
function passwordProblem(password, email = '') {
  const value = typeof password === 'string' ? password : '';
  if (value.length < MIN_PASSWORD_LENGTH) return `Use at least ${MIN_PASSWORD_LENGTH} characters.`;
  if (Buffer.byteLength(value, 'utf8') > MAX_PASSWORD_BYTES) return 'That password is too long. Use fewer than 200 characters.';
  const lowered = value.toLowerCase();
  const mail = String(email || '').toLowerCase();
  if (COMMON_PASSWORDS.has(lowered) || /^(.)\1+$/.test(value)) return 'That password is too easy to guess. Pick a longer, less common one.';
  if (mail && (lowered === mail || lowered === mail.split('@')[0])) return 'Do not use your email address as your password.';
  return '';
}

function scryptAsync(password, salt, params) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, params.keylen, { N: params.N, r: params.r, p: params.p, maxmem: params.maxmem }, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scryptAsync(String(password), salt, SCRYPT_PARAMS);
  return [SCRYPT_PREFIX, SCRYPT_PARAMS.N, SCRYPT_PARAMS.r, SCRYPT_PARAMS.p, salt.toString('base64'), key.toString('base64')].join('$');
}

async function verifyPasswordHash(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 6 || parts[0] !== SCRYPT_PREFIX) return false;
  const [, n, r, p, saltB64, keyB64] = parts;
  const params = { N: Number(n), r: Number(r), p: Number(p), maxmem: SCRYPT_PARAMS.maxmem };
  const expected = Buffer.from(keyB64, 'base64');
  if (!Number.isInteger(params.N) || params.N < 2 || params.N > SCRYPT_PARAMS.N * 2 || !expected.length) return false;
  try {
    const actual = await scryptAsync(String(password), Buffer.from(saltB64, 'base64'), { ...params, keylen: expected.length });
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

// A real hash to compare against when the address has no account, so a wrong address and a wrong password take as long.
let decoyHashPromise = null;
function decoyHash() {
  if (!decoyHashPromise) decoyHashPromise = hashPassword(crypto.randomBytes(18).toString('base64'));
  return decoyHashPromise;
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function createPasswordStore({ dir, now = () => Date.now() } = {}) {
  if (!dir) throw new Error('createPasswordStore: dir is required');
  const storePath = path.join(dir, STORE_FILE);

  function read() {
    try {
      const raw = JSON.parse(fs.readFileSync(storePath, 'utf8'));
      return {
        accounts: raw && typeof raw.accounts === 'object' && raw.accounts ? raw.accounts : {},
        tokens: raw && typeof raw.tokens === 'object' && raw.tokens ? raw.tokens : {},
      };
    } catch {
      return { accounts: {}, tokens: {} };
    }
  }

  function write(data) {
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${storePath}.${process.pid}.${now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(data), { mode: 0o600 });
    fs.renameSync(tmpPath, storePath);
  }

  function pruneTokens(data) {
    const nowMs = now();
    for (const [hash, token] of Object.entries(data.tokens)) {
      if (!token || Number(token.expiresAt) <= nowMs) delete data.tokens[hash];
    }
    const hashes = Object.keys(data.tokens);
    while (hashes.length > MAX_STORED_TOKENS) delete data.tokens[hashes.shift()];
  }

  return {
    hasAccount(email) {
      return Boolean(read().accounts[email]);
    },
    async verify(email, password) {
      const account = read().accounts[email];
      const ok = await verifyPasswordHash(password, account ? account.hash : await decoyHash());
      return Boolean(account) && ok;
    },
    async setPassword(email, password) {
      const hash = await hashPassword(password);
      const data = read();
      const nowMs = now();
      const existing = data.accounts[email];
      data.accounts[email] = { hash, createdAt: existing ? existing.createdAt : nowMs, passwordChangedAt: nowMs };
      write(data);
    },
    // Returns the raw link value to email. The store keeps only its hash.
    issueToken(purpose, email, next = '/dashboard') {
      if (!TOKEN_TTL_MS[purpose]) throw new Error(`unknown token purpose: ${purpose}`);
      const data = read();
      pruneTokens(data);
      // Older links stay valid, so someone else asking for a link cannot cancel yours; at most three are open at once.
      const open = Object.entries(data.tokens).filter(([, token]) => token.email === email).sort((a, b) => a[1].createdAt - b[1].createdAt);
      for (const [hash] of open.slice(0, Math.max(0, open.length - (MAX_OPEN_LINKS - 1)))) delete data.tokens[hash];
      const raw = crypto.randomBytes(32).toString('base64url');
      const nowMs = now();
      data.tokens[sha256Hex(raw)] = { purpose, email, next, createdAt: nowMs, expiresAt: nowMs + TOKEN_TTL_MS[purpose] };
      write(data);
      return raw;
    },
    // Looks at a link without using it, so opening it (or a mail scanner fetching it) costs nothing.
    peekToken(raw) {
      if (typeof raw !== 'string' || raw.length < 20 || raw.length > 200) return null;
      const token = read().tokens[sha256Hex(raw)];
      return token && Number(token.expiresAt) > now() ? { purpose: token.purpose, email: token.email, next: token.next } : null;
    },
    // Uses a link up. Only the first caller gets the details.
    consumeToken(raw) {
      if (typeof raw !== 'string' || raw.length < 20 || raw.length > 200) return null;
      const data = read();
      const hash = sha256Hex(raw);
      const token = data.tokens[hash];
      if (!token) return null;
      // Using one link closes every other open link for the address.
      for (const [otherHash, other] of Object.entries(data.tokens)) {
        if (otherHash === hash || other.email === token.email) delete data.tokens[otherHash];
      }
      write(data);
      return Number(token.expiresAt) > now() ? { purpose: token.purpose, email: token.email, next: token.next } : null;
    },
  };
}

// Fixed-window counters in memory. A restart clears them, which only ever lets someone try again.
function createAttemptLimiter({ now = () => Date.now(), maxKeys = 20000 } = {}) {
  const windows = new Map();
  function prune(nowMs) {
    for (const [key, entry] of windows) {
      if (entry.resetAt <= nowMs) windows.delete(key);
    }
    while (windows.size >= maxKeys) windows.delete(windows.keys().next().value);
  }
  function entryFor(key, windowMs) {
    const nowMs = now();
    let entry = windows.get(key);
    if (!entry || entry.resetAt <= nowMs) {
      prune(nowMs);
      entry = { count: 0, resetAt: nowMs + windowMs };
      windows.set(key, entry);
    }
    return entry;
  }
  return {
    // Counts one attempt and says whether it is within the limit.
    hit(key, limit, windowMs) {
      const entry = entryFor(key, windowMs);
      entry.count += 1;
      return entry.count <= limit;
    },
    isOver(key, limit) {
      const entry = windows.get(key);
      return Boolean(entry) && entry.resetAt > now() && entry.count >= limit;
    },
    clear(key) {
      windows.delete(key);
    },
    clearAll() {
      windows.clear();
    },
  };
}

// ---- Pages and form handlers -------------------------------------------------------------------------------------
/**
 * Pages and form handlers for email and password accounts: /signin (the form lives on that page), /signup,
 * /forgot-password, /signin/check-email and /signin/set-password. The account store, hashing and limits live in
 * scripts/password-auth.js; this file only joins them to the server's sessions and mailer.
 *
 * Sign-up and "forgot password" are the same act: ThumbGate emails a single-use link to the address, and the page that
 * link opens is where the password is chosen. A typed address alone never signs anyone in, and the reply to every
 * request is the same whether or not the address already has an account.
 */

const FIFTEEN_MINUTES = 15 * 60 * 1000;
const ONE_HOUR = 60 * 60 * 1000;
const MAX_FAILED_LOGINS = 8;
const MAX_FORM_BYTES = 8 * 1024;

const PAGE_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Frame-Options': 'DENY',
  'X-Robots-Tag': 'noindex, nofollow',
  // The set-password link carries its token in the address, so nothing may carry it to another site. Same-origin keeps
  // the browser's Origin header on form posts (no-referrer makes browsers send "Origin: null").
  'Referrer-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
};
const PAGE_OPTIONS = { ga: false, funnel: false, clarity: false };

// Large type, high contrast and a 52px target on every control: this page is read by people of every age.
const FORM_STYLE = `
  body { font-size: 18px; line-height: 1.55; }
  main { width: min(480px, calc(100vw - 32px)); }
  h1 { font-size: 26px; line-height: 1.25; }
  label { display: block; margin: 18px 0 6px; font-weight: 700; }
  input[type=email], input[type=password] { display: block; width: 100%; min-height: 52px; padding: 10px 14px; border-radius: 8px; border: 2px solid var(--line); background: var(--bg); color: var(--fg); font: inherit; }
  input[type=email]:focus, input[type=password]:focus { border-color: var(--accent); outline: 3px solid var(--accent); outline-offset: 1px; }
  button.primary { min-height: 54px; margin-top: 22px; background: var(--accent); border-color: var(--accent); color: var(--on-accent); font-size: 18px; font-weight: 700; }
  .or { display: flex; align-items: center; gap: 12px; margin: 22px 0 0; color: var(--muted); font-size: 16px; }
  .or::before, .or::after { content: ""; flex: 1; border-top: 1px solid var(--line); }
  .err { margin: 0 0 16px; padding: 12px 14px; border-radius: 8px; border: 2px solid #f87171; color: var(--fg); }
  .hint { margin: 6px 0 0; color: var(--muted); font-size: 16px; }
  .links { margin: 20px 0 0; font-size: 17px; }
  .links a, p a { color: var(--accent); font-weight: 700; }
  @media (prefers-color-scheme: light) { .err { background: #fef2f2; } }
`;

const LOGIN_ERRORS = {
  invalid: 'That email and password do not match. Check them and try again, or reset your password.',
  locked: 'There were too many tries for that email. Wait 15 minutes, or reset your password with the link below.',
  busy: 'Too many attempts from your network. Please wait a few minutes and try again.',
};

function createPasswordAuthRoutes(deps) {
  const {
    sendHtml,
    parseFormBody,
    safeNextPath,
    escape,
    pageStyle,
    getStoreDir,
    getClientIp,
    isSameOrigin,
    getLinkOrigin,
    isOwnerEmail,
    endSessionsForEmail,
    completeSession,
    mailer,
    now = () => Date.now(),
    log = (message) => console.warn(message),
  } = deps;

  const limiter = createAttemptLimiter({ now });
  const storeFor = () => createPasswordStore({ dir: getStoreDir(), now });

  function shell(title, bodyHtml) {
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="same-origin">
<title>${escape(title)} - ThumbGate</title>
<style>${pageStyle}${FORM_STYLE}</style>
</head>
<body>
<main>
${bodyHtml}
</main>
</body>
</html>
`;
  }

  function send(res, status, html, headOnly = false) {
    sendHtml(res, status, html, PAGE_HEADERS, { ...PAGE_OPTIONS, headOnly });
  }

  function redirect(res, location, extraHeaders = {}) {
    res.writeHead(303, { 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store', Location: location, ...extraHeaders });
    res.end();
  }

  const nextQuery = (next) => (next && next !== '/dashboard' ? `?next=${encodeURIComponent(next)}` : '');

  // The email form shown under the Google and Apple buttons on /signin.
  function renderEmailSignin(nextPath, errorCode = '') {
    const next = safeNextPath(nextPath);
    const error = LOGIN_ERRORS[errorCode] ? `<p class="err" role="alert">${escape(LOGIN_ERRORS[errorCode])}</p>` : '';
    return `<div class="or" role="separator">or sign in with your email</div>
  ${error}<form method="post" action="/signin/password" novalidate>
    <input type="hidden" name="next" value="${escape(next)}">
    <label for="pwEmail">Email address</label>
    <input id="pwEmail" name="email" type="email" autocomplete="username" inputmode="email" autocapitalize="none" spellcheck="false" required maxlength="254">
    <label for="pwPassword">Password</label>
    <input id="pwPassword" name="password" type="password" autocomplete="current-password" required maxlength="256">
    <button class="primary" id="pwSubmit" type="submit">Sign in with email</button>
  </form>
  <p class="links"><a id="pwForgot" href="/forgot-password${nextQuery(next)}">Forgot your password?</a><br><a id="pwSignup" href="/signup${nextQuery(next)}">New here? Create an account</a></p>`;
  }

  function renderRequestPage(kind, nextPath, message = '', headOnly = false) {
    const next = safeNextPath(nextPath);
    const isSignup = kind === 'signup';
    const alert = message ? `<p class="err" role="alert">${escape(message)}</p>` : '';
    return shell(isSignup ? 'Create your account' : 'Reset your password', `  <h1>${isSignup ? 'Create your ThumbGate account' : 'Reset your password'}</h1>
  <p>${isSignup
    ? 'Enter your email address. We will email you a link where you choose a password. That is how we know the address is yours.'
    : 'Enter the email address you signed up with. We will email you a link where you choose a new password.'}</p>
  ${alert}<form method="post" action="${isSignup ? '/signup' : '/forgot-password'}" novalidate>
    <input type="hidden" name="next" value="${escape(next)}">
    <label for="reqEmail">Email address</label>
    <input id="reqEmail" name="email" type="email" autocomplete="email" inputmode="email" autocapitalize="none" spellcheck="false" required maxlength="254" autofocus>
    <button class="primary" id="reqSubmit" type="submit">Email me a link</button>
  </form>
  <p class="links"><a href="/signin${nextQuery(next)}">Back to sign in</a>${isSignup ? '' : `<br><a href="/signup${nextQuery(next)}">New here? Create an account</a>`}</p>`);
  }

  function renderCheckEmail() {
    return shell('Check your email', `  <h1>Check your email</h1>
  <p>If that address can be used with ThumbGate, a link is on its way. Open it to choose your password.</p>
  <p>The link works once. It lasts 1 hour for a password reset and 24 hours for a new account. If you do not see it in a few minutes, look in your spam folder.</p>
  <p class="links"><a href="/signin">Back to sign in</a></p>`);
  }

  function renderSetPassword(token, email, message = '') {
    const alert = message ? `<p class="err" role="alert">${escape(message)}</p>` : '';
    return shell('Choose a password', `  <h1>Choose a password</h1>
  <p>For <strong>${escape(email)}</strong></p>
  ${alert}<form method="post" action="/signin/set-password" novalidate>
    <input type="hidden" name="token" value="${escape(token)}">
    <label for="newPassword">New password</label>
    <input id="newPassword" name="password" type="password" autocomplete="new-password" required minlength="${MIN_PASSWORD_LENGTH}" maxlength="256" autofocus>
    <p class="hint">At least ${MIN_PASSWORD_LENGTH} characters. A few words in a row is easy to remember and hard to guess.</p>
    <label for="confirmPassword">Type it again</label>
    <input id="confirmPassword" name="confirm" type="password" autocomplete="new-password" required maxlength="256">
    <button class="primary" id="setSubmit" type="submit">Save password and sign in</button>
  </form>`);
  }

  function renderLinkProblem() {
    return shell('Link expired', `  <h1>That link has expired</h1>
  <p>Links work once and run out after a while. Ask for a new one and we will email it right away.</p>
  <p class="links"><a id="newLink" href="/forgot-password">Email me a new link</a><br><a href="/signin">Back to sign in</a></p>`);
  }

  function renderBusy() {
    return shell('Please wait', `  <h1>Please wait a few minutes</h1>
  <p>There were too many attempts from your network. Try again shortly.</p>
  <p class="links"><a href="/signin">Back to sign in</a></p>`);
  }

  function refuseCrossSite(res) {
    send(res, 403, shell('Not allowed', '  <h1>That did not work</h1>\n  <p>Please use the form on thumbgate.ai.</p>\n  <p class="links"><a href="/signin">Back to sign in</a></p>'));
  }

  function emailLink(token, req) {
    return `${getLinkOrigin(req)}/signin/set-password?token=${encodeURIComponent(token)}`;
  }

  // Runs after the reply is sent, so the reply takes the same time for every address.
  async function mailLink(req, email, next) {
    if (isOwnerEmail(email)) return; // Owners sign in with Google or Apple only.
    const ip = getClientIp(req);
    if (!limiter.hit(`mail-ip:${ip}`, 10, ONE_HOUR) || !limiter.hit(`mail-address:${email}`, 3, ONE_HOUR)) return;
    const store = storeFor();
    const purpose = store.hasAccount(email) ? 'reset' : 'signup';
    const token = store.issueToken(purpose, email, next);
    const result = await mailer.sendPasswordLinkEmail({
      to: email,
      kind: purpose,
      link: emailLink(token, req),
      expiresInText: purpose === 'reset' ? '1 hour' : '24 hours',
    });
    if (!result || !result.sent) log(`[password-auth] link email not sent (${(result && result.reason) || 'unknown'})`);
  }

  async function handleRequestPost(req, res, kind) {
    if (!isSameOrigin(req)) return refuseCrossSite(res);
    const form = await parseFormBody(req, MAX_FORM_BYTES);
    const next = safeNextPath(form.next);
    const email = normalizeEmail(form.email);
    if (!email) {
      send(res, 400, renderRequestPage(kind, next, 'Enter a full email address, like name@example.com.'));
      return;
    }
    Promise.resolve().then(() => mailLink(req, email, next)).catch((err) => log(`[password-auth] link email failed: ${err && err.message}`));
    redirect(res, '/signin/check-email');
  }

  async function handleLogin(req, res) {
    if (!isSameOrigin(req)) return refuseCrossSite(res);
    const form = await parseFormBody(req, MAX_FORM_BYTES);
    const next = safeNextPath(form.next);
    const back = (code) => redirect(res, `/signin?next=${encodeURIComponent(next)}&pw_error=${code}`);
    if (!limiter.hit(`login-ip:${getClientIp(req)}`, 40, FIFTEEN_MINUTES)) return back('busy');
    const email = normalizeEmail(form.email);
    const password = typeof form.password === 'string' ? form.password : '';
    if (!email || !password || password.length > 256) return back('invalid');
    if (limiter.isOver(`login-fail:${email}`, MAX_FAILED_LOGINS)) return back('locked');
    // Owner addresses never sign in with a password, and a wrong address costs the same time as a wrong password.
    const ok = await storeFor().verify(email, password) && !isOwnerEmail(email);
    if (!ok) {
      limiter.hit(`login-fail:${email}`, MAX_FAILED_LOGINS, FIFTEEN_MINUTES);
      return back('invalid');
    }
    limiter.clear(`login-fail:${email}`);
    await completeSession(res, { provider: 'password', email, redirectStatus: 303, next });
  }

  async function handleSetPassword(req, res) {
    if (!isSameOrigin(req)) return refuseCrossSite(res);
    if (!limiter.hit(`setpw-ip:${getClientIp(req)}`, 30, FIFTEEN_MINUTES)) return send(res, 429, renderBusy());
    const form = await parseFormBody(req, MAX_FORM_BYTES);
    const token = typeof form.token === 'string' ? form.token : '';
    const store = storeFor();
    const pending = store.peekToken(token);
    if (!pending || isOwnerEmail(pending.email)) return send(res, 410, renderLinkProblem());
    const password = typeof form.password === 'string' ? form.password : '';
    const problem = password !== form.confirm ? 'The two passwords are not the same. Type them again.' : passwordProblem(password, pending.email);
    if (problem) return send(res, 400, renderSetPassword(token, pending.email, problem));
    const used = store.consumeToken(token);
    if (!used) return send(res, 410, renderLinkProblem());
    await store.setPassword(used.email, password);
    // A reset signs out everywhere the old password might have been used; the person signs in again below.
    if (used.purpose === 'reset') endSessionsForEmail(used.email);
    limiter.clear(`login-fail:${used.email}`);
    await completeSession(res, { provider: 'password', email: used.email, redirectStatus: 303, next: used.next });
  }

  // Returns true when it answered the request.
  async function handle(req, res, parsed, { isHead = false } = {}) {
    const pathname = parsed.pathname;
    const isGet = req.method === 'GET' || isHead;
    const next = parsed.searchParams.get('next');
    if (isGet && (pathname === '/signup' || pathname === '/forgot-password')) {
      send(res, 200, renderRequestPage(pathname === '/signup' ? 'signup' : 'reset', next), isHead);
      return true;
    }
    if (isGet && pathname === '/signin/check-email') {
      send(res, 200, renderCheckEmail(), isHead);
      return true;
    }
    if (isGet && pathname === '/signin/set-password') {
      const token = parsed.searchParams.get('token') || '';
      const pending = storeFor().peekToken(token);
      send(res, pending ? 200 : 410, pending ? renderSetPassword(token, pending.email) : renderLinkProblem(), isHead);
      return true;
    }
    if (req.method !== 'POST') return false;
    if (pathname === '/signup') await handleRequestPost(req, res, 'signup');
    else if (pathname === '/forgot-password') await handleRequestPost(req, res, 'reset');
    else if (pathname === '/signin/password') await handleLogin(req, res);
    else if (pathname === '/signin/set-password') await handleSetPassword(req, res);
    else return false;
    return true;
  }

  return { handle, renderEmailSignin, formStyle: FORM_STYLE, resetLimits: () => limiter.clearAll(), TOKEN_TTL_MS };
}

module.exports = {
  MIN_PASSWORD_LENGTH,
  TOKEN_TTL_MS,
  normalizeEmail,
  passwordProblem,
  hashPassword,
  verifyPasswordHash,
  createPasswordStore,
  createAttemptLimiter,
  createPasswordAuthRoutes,
  LOGIN_ERRORS,
};
