'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const readline = require('node:readline');
const billing = require('./billing');
const ownerTelemetry = require('./owner-telemetry');
const opsLog = require('./ops-log');
const opsReport = require('./ops-report');
const ownerAlerts = require('./owner-alerts');
const costMeter = require('./cost-meter');
const unitEconomics = require('./unit-economics');
const clarity = require('./clarity');

const JSON_LIMIT = 8 * 1024 * 1024;
const LOG_LIMIT = 16 * 1024 * 1024;
const RESPONSE_LIMIT = 1024 * 1024;
const RESOURCES = Object.freeze({ customers: 'cus', subscriptions: 'sub', payments: 'ch', refunds: 're', products: 'prod', prices: 'price', 'subscription-items': 'si' });
const SECTIONS = new Set(['overview', 'money', 'data', 'analytics', 'observability', 'summary', 'alerts', 'economics', 'behavior', 'sources', 'leads']);
const LEADS_SHOWN = 200;
const MONEY_CACHE_MS = 60000;
const CHECKOUT_LOG_MAX = 100;
let moneyCache = null;
const PRIVATE_HEADERS = Object.freeze({ 'Cache-Control': 'private, no-store', Vary: 'Cookie', 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' });
let activeCollections = 0;
const text = (value, max = 256) => typeof value === 'string' ? value.slice(0, max) : null;
const number = (value) => Number.isFinite(value) ? value : null;
const id = (value) => text(typeof value === 'object' ? value?.id : value, 128);
const object = (value) => value && typeof value === 'object' && !Array.isArray(value);
const stopped = (signal) => { if (signal?.aborted) throw Object.assign(new Error('Collection stopped'), { code: 'collection_timeout' }); };
const failure = (code) => Object.assign(new Error(code), { code });

function adminPath(raw) {
  try {
    const decoded = decodeURIComponent(raw);
    return { matched: decoded === '/admin' || decoded === '/admin.html' || decoded.startsWith('/admin/') || decoded === '/v1/admin' || decoded.startsWith('/v1/admin/'), pathname: decoded };
  } catch { return { matched: true, pathname: null }; }
}

function parseAdminRoute(pathname, params) {
  if (pathname === '/admin' || pathname === '/admin/' || pathname === '/admin.html') {
    // The page takes no options: any query string (for example ?product=dayglass) is ignored and the ThumbGate board is served.
    return { page: true };
  }
  const match = /^\/v1\/admin\/([^/]+)(?:\/([^/]+))?$/.exec(pathname || '');
  if (!match || (!SECTIONS.has(match[1]) && match[1] !== 'stripe')) return null;
  const section = match[1];
  const resource = match[2];
  if (section === 'stripe' ? !Object.hasOwn(RESOURCES, resource || '') : Boolean(resource)) return null;
  const allowed = section === 'stripe' ? ['limit', 'starting_after', ...(resource === 'subscription-items' ? ['subscription'] : [])] : section === 'data' ? ['limit', 'cursor'] : [];
  for (const key of params.keys()) if (!allowed.includes(key) || params.getAll(key).length !== 1) throw failure('invalid_query');
  const limitRaw = params.get('limit');
  const max = section === 'data' ? 50 : 100;
  if (limitRaw !== null && (!/^[1-9][0-9]*$/.test(limitRaw) || Number(limitRaw) > max)) throw failure('invalid_query');
  const limit = limitRaw === null ? 25 : Number(limitRaw);
  const cursor = params.get(section === 'data' ? 'cursor' : 'starting_after') || '';
  // Stripe charge lists can return ch_ or py_ identifiers. Accept both only
  // for payments, so the nextCursor we return is valid for the next request.
  const cursorPrefix = resource === 'payments' ? '(?:ch|py)' : RESOURCES[resource];
  if (section === 'stripe' && cursor && !new RegExp(`^${cursorPrefix}_[A-Za-z0-9]{1,120}$`).test(cursor)) throw failure('invalid_query');
  let offset = 0;
  if (section === 'data' && cursor) {
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(cursor)) throw failure('invalid_query');
    const decoded = Buffer.from(cursor, 'base64url').toString();
    if (!/^accounts:[0-9]{1,6}$/.test(decoded) || Buffer.from(decoded).toString('base64url') !== cursor) throw failure('invalid_query');
    offset = Number(decoded.split(':')[1]);
  }
  const subscription = params.get('subscription');
  if (resource === 'subscription-items' && !/^sub_[A-Za-z0-9]{1,120}$/.test(subscription || '')) throw failure('invalid_query');
  return { section, resource, limit, cursor, offset, subscription };
}

function guardPath(root, candidate) {
  const lexicalRoot = path.resolve(root);
  const absoluteRoot = fs.realpathSync(lexicalRoot);
  const resolved = path.resolve(candidate);
  const within = (value, base) => value === base || value.startsWith(base + path.sep);
  if (!within(resolved, lexicalRoot) && !within(resolved, absoluteRoot)) throw failure('unsafe_path');
  const relative = path.relative(within(resolved, lexicalRoot) ? lexicalRoot : absoluteRoot, resolved);
  let current = absoluteRoot;
  for (const component of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    try { if (fs.lstatSync(current).isSymbolicLink()) throw failure('unsafe_path'); }
    catch (error) { if (error.code === 'ENOENT') break; throw error; }
  }
  return path.join(absoluteRoot, relative);
}

function readObject(root, filename) {
  let fd;
  try {
    const target = guardPath(root, path.join(root, filename));
    fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > JSON_LIMIT) return { state: 'oversized', value: {} };
    const value = JSON.parse(fs.readFileSync(fd, 'utf8'));
    if (!object(value)) return { state: 'corrupt', value: {} };
    return { state: 'ok', value };
  } catch (error) { return { state: error.code === 'ENOENT' ? 'missing' : 'corrupt', value: {} }; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

const SESSION_TOKEN_HASH_CACHE = new Map();
const SESSION_TOKEN_HASH_CACHE_LIMIT = 2048;

function hashSessionToken(token) {
  const raw = String(token || '');
  const cached = SESSION_TOKEN_HASH_CACHE.get(raw);
  if (cached) return cached;
  const derived = crypto.scryptSync(raw, 'thumbgate:session-token-v1', 32, { N: 16384, r: 8, p: 1 }).toString('hex');
  if (SESSION_TOKEN_HASH_CACHE.size >= SESSION_TOKEN_HASH_CACHE_LIMIT) {
    SESSION_TOKEN_HASH_CACHE.delete(SESSION_TOKEN_HASH_CACHE.keys().next().value);
  }
  SESSION_TOKEN_HASH_CACHE.set(raw, derived);
  return derived;
}

function readOwnerIdentity({ feedbackDir, token, isOwner, now = Date.now() }) {
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) return null;
  const store = readObject(feedbackDir, 'auth-sessions.json');
  if (store.state !== 'ok') return null;
  const entry = store.value[hashSessionToken(token)];
  if (!object(entry) || !['apple', 'google'].includes(entry.ssoProvider) || !Number.isFinite(entry.expiresAt)
    || entry.expiresAt <= now || !isOwner(entry.ssoEmail)) return null;
  return { provider: entry.ssoProvider };
}

// Three states: no usable session, a valid session that is not the owner (any provider, API-key sessions included), or the owner.
function readSessionState({ feedbackDir, token, isOwner, now = Date.now() }) {
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) return { state: 'none' };
  const store = readObject(feedbackDir, 'auth-sessions.json');
  if (store.state !== 'ok') return { state: 'none' };
  const entry = store.value[hashSessionToken(token)];
  if (!object(entry) || !Number.isFinite(entry.expiresAt) || entry.expiresAt <= now) return { state: 'none' };
  const provider = ['apple', 'google'].includes(entry.ssoProvider) ? entry.ssoProvider : 'key';
  if (provider !== 'key' && isOwner(entry.ssoEmail)) return { state: 'owner', provider };
  return { state: 'non_owner', provider };
}

function envelope(source, data, warnings = [], status = warnings.length ? 'partial' : 'ok') {
  return { status, generatedAt: new Date().toISOString(), source, data, warnings };
}

function createRuntimeObservations(now = Date.now()) {
  const errors = [];
  const buckets = new Map();
  const trim = (stamp) => { for (const key of buckets.keys()) if (key < Math.floor(stamp / 1000) - 59) buckets.delete(key); };
  const timings = new Map();
  const percentile = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
  return {
    // Response time per route category, kept for the newest 1,000 requests of each. Resets when the server restarts.
    recordTiming(route, ms) {
      if (!Number.isFinite(ms) || ms < 0) return;
      const list = timings.get(route) || [];
      list.push(ms);
      if (list.length > 1000) list.shift();
      timings.set(route, list);
    },
    speed() {
      const out = {};
      for (const [route, list] of timings) {
        const sorted = list.slice().sort((a, b) => a - b);
        out[route] = { samples: sorted.length, p50: Math.round(percentile(sorted, 0.5)), p95: Math.round(percentile(sorted, 0.95)) };
      }
      return out;
    },
    recordResponse(status, route, stamp = Date.now()) {
      if (status < 500 || status > 599) return;
      errors.push({ timestamp: new Date(stamp).toISOString(), status, route: ['admin', 'telemetry', 'health', 'api', 'page'].includes(route) ? route : 'other' });
      if (errors.length > 100) errors.shift();
    },
    recordTelemetry(persisted, stamp = Date.now()) {
      if (!persisted) return;
      trim(stamp);
      const key = Math.floor(stamp / 1000);
      buckets.set(key, (buckets.get(key) || 0) + 1);
    },
    snapshot(stamp = Date.now()) {
      trim(stamp);
      let events = 0;
      for (const [second, count] of buckets) if (second <= Math.floor(stamp / 1000)) events += count;
      return { processStartedAt: new Date(now).toISOString(), recentErrors: errors.slice(), errorRetention: 'last_100_http_5xx_since_process_start', telemetry: { events, windowSeconds: Math.min(60, Math.max(0, (stamp - now) / 1000)), observationStartedAt: new Date(now).toISOString(), resolutionSeconds: 1, retainedSeconds: buckets.size, windowStart: new Date(Math.max(now, (Math.floor(stamp / 1000) - 59) * 1000)).toISOString() } };
    },
  };
}

function projectStripe(resource, row) {
  const customer = object(row.customer) ? row.customer : null;
  const base = { id: id(row.id), created: number(row.created), livemode: typeof row.livemode === 'boolean' ? row.livemode : typeof row.charge?.livemode === 'boolean' ? row.charge.livemode : null, classification: billing.classifyRevenueRecord(row) };
  const price = (item) => ({ id: id(item.id), product: id(item.product), active: typeof item.active === 'boolean' ? item.active : null, unit_amount: number(item.unit_amount), currency: text(item.currency, 3), recurring: item.recurring ? { interval: text(item.recurring.interval, 16), interval_count: number(item.recurring.interval_count) } : null });
  if (resource === 'subscription-items') return { ...base, quantity: number(row.quantity), current_period_end: number(row.current_period_end), price: price(row.price || {}) };
  if (resource === 'customers') return { ...base, name: text(row.name), email: text(row.email, 320) };
  if (resource === 'subscriptions') return { ...base, customer: id(row.customer), customerName: text(customer?.name), customerEmail: text(customer?.email, 320), status: text(row.status, 32), current_period_end: number(row.current_period_end), cancel_at_period_end: row.cancel_at_period_end === true, items: (row.items?.data || []).slice(0, 100).map((item) => ({ quantity: number(item.quantity), current_period_end: number(item.current_period_end), price: price(item.price || {}) })), itemsComplete: row.items?.has_more !== true };
  if (resource === 'payments') return { ...base, customer: id(row.customer), amount: number(row.amount), currency: text(row.currency, 3), paid: row.paid === true, status: text(row.status, 32), amount_refunded: number(row.amount_refunded) };
  if (resource === 'refunds') return { ...base, charge: id(row.charge), amount: number(row.amount), currency: text(row.currency, 3), status: text(row.status, 32) };
  if (resource === 'products') return { ...base, name: text(row.name), active: row.active === true };
  return { ...base, ...price(row) };
}

async function collectStripe(route, deps, signal) {
  stopped(signal);
  const stripe = (deps.getStripeClient || billing.getStripeClient)();
  const api = stripe[route.resource === 'payments' ? 'charges' : route.resource === 'subscription-items' ? 'subscriptionItems' : route.resource];
  const params = { limit: route.limit, ...(route.cursor ? { starting_after: route.cursor } : {}) };
  if (route.resource === 'subscriptions') params.status = 'all';
  if (route.resource === 'subscription-items') params.subscription = route.subscription;
  if (['subscriptions', 'payments'].includes(route.resource)) params.expand = ['data.customer'];
  if (route.resource === 'refunds') params.expand = ['data.charge.customer'];
  const result = await deadline(billing.withStripeReadSlot(() => api.list(params, { timeout: 8000, maxNetworkRetries: 0 }), { signal }), 8000, signal);
  stopped(signal);
  if (!Array.isArray(result?.data)) throw failure('provider_unavailable');
  const records = result.data.map((row) => projectStripe(route.resource, row));
  const warnings = records.some((row) => row.itemsComplete === false) ? ['subscription_items_incomplete'] : [];
  return envelope('stripe_account', { records, hasMore: result.has_more === true, nextCursor: result.has_more && records.length ? records.at(-1).id : null }, warnings);
}

async function countRecords(root, target, signal) {
  stopped(signal);
  let stream;
  let lines;
  let total = 0;
  let malformedLines = 0;
  try {
    const safe = guardPath(root, target);
    const stat = await fs.promises.lstat(safe);
    if (!stat.isFile()) throw failure('unsafe_path');
    stream = fs.createReadStream(safe, { flags: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW, start: 0, end: LOG_LIMIT - 1, signal });
    lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
    let scanned = 0;
    for await (const line of lines) {
      stopped(signal);
      if (!line.trim()) continue;
      scanned += 1;
      try { if (object(JSON.parse(line))) total += 1; else malformedLines += 1; } catch { malformedLines += 1; }
      if (scanned >= 100000) return { total, complete: false, malformedLines, state: 'truncated' };
    }
    const complete = stat.size <= LOG_LIMIT && !malformedLines;
    return { total, complete, malformedLines, state: complete ? 'ok' : stat.size > LOG_LIMIT ? 'truncated' : 'corrupt' };
  } catch (error) {
    stopped(signal);
    return { total: null, complete: false, malformedLines, state: error.code === 'ENOENT' ? 'missing' : 'unavailable' };
  } finally { lines?.close(); stream?.destroy(); }
}

async function countPartition(root, partition, signal) {
  if (!/^(tenant|sso_free)_[a-f0-9]{24}$/.test(partition)) throw failure('unsafe_path');
  const dir = guardPath(root, path.join(root, 'tenants', partition));
  try { await fs.promises.access(dir); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { partition, state: 'no_hosted_data', feedback: { total: 0, complete: true, state: 'absent_tenant', malformedLines: 0 }, lessons: { total: 0, complete: true, state: 'absent_tenant', malformedLines: 0 } };
  }
  const feedback = await countRecords(root, path.join(dir, 'feedback-log.jsonl'), signal);
  const lessons = await countRecords(root, path.join(dir, 'memory-log.jsonl'), signal);
  return { partition, state: feedback.complete && lessons.complete ? 'ok' : 'partial', feedback, lessons };
}

async function collectData(route, deps, signal) {
  const root = deps.feedbackDir;
  const keys = readObject(root, 'api-keys.json');
  const sessions = readObject(root, 'auth-sessions.json');
  const warnings = [];
  if (keys.state !== 'ok' || !object(keys.value.keys)) warnings.push('key_store_' + (keys.state === 'ok' ? 'corrupt' : keys.state));
  if (sessions.state !== 'ok') warnings.push('session_store_' + sessions.state);
  const usableKeys = keys.state === 'ok' && object(keys.value.keys);
  const usableSessions = sessions.state === 'ok';
  if (!usableKeys && !usableSessions) return envelope('current_known_accounts', null, warnings, 'unavailable');
  const inventoryComplete = usableKeys && usableSessions;
  const accounts = new Map();
  const emailCustomers = new Map();
  const normalized = (email) => typeof email === 'string' ? email.trim().toLowerCase() : '';
  for (const meta of Object.values(usableKeys ? keys.value.keys : {})) {
    if (!object(meta) || typeof meta.customerId !== 'string' || !meta.customerId) continue;
    const email = normalized(meta.customerEmail);
    const key = 'paid:' + meta.customerId;
    if (!accounts.has(key)) accounts.set(key, { customerId: meta.customerId, email, createdAt: text(meta.createdAt), hasActiveKey: false, hasCurrentSession: false, freeEmails: new Set() });
    accounts.get(key).hasActiveKey ||= meta.active === true;
    if (email) { const matches = emailCustomers.get(email) || new Set(); matches.add(key); emailCustomers.set(email, matches); }
  }
  for (const session of Object.values(sessions.value)) {
    if (!object(session) || !['apple', 'google'].includes(session.ssoProvider) || !(session.expiresAt > Date.now())) continue;
    const email = normalized(session.ssoEmail);
    if (!email) continue;
    const customerKey = session.customerId ? 'paid:' + session.customerId : null;
    if (customerKey && !accounts.has(customerKey)) accounts.set(customerKey, { customerId: session.customerId, email, createdAt: Number.isFinite(session.createdAt) ? new Date(session.createdAt).toISOString() : null, hasActiveKey: false, hasCurrentSession: true, freeEmails: new Set() });
    const matches = emailCustomers.get(email);
    const joined = customerKey && accounts.has(customerKey) ? customerKey : matches?.size === 1 ? [...matches][0] : null;
    const key = joined || 'sso:' + email;
    if (!accounts.has(key)) accounts.set(key, { customerId: null, email, createdAt: Number.isFinite(session.createdAt) ? new Date(session.createdAt).toISOString() : null, hasActiveKey: false, hasCurrentSession: true, possibleDuplicate: Boolean(matches?.size > 1), freeEmails: new Set() });
    accounts.get(key).hasCurrentSession = true;
    // A paid key can carry no email of its own; the signed-in session's email is the identity that joined it.
    (accounts.get(key).sessionEmails ||= new Set()).add(email);
    if (!session.customerId || session.subjectType === 'sso_free') accounts.get(key).freeEmails.add(email);
  }
  const ordered = [...accounts.entries()].sort(([a], [b]) => a.localeCompare(b));
  const page = ordered.slice(route.offset, route.offset + route.limit);
  const records = [];
  for (const [, account] of page) {
    stopped(signal);
    await new Promise((resolve) => setImmediate(resolve));
    const partitions = new Set();
    if (account.customerId) partitions.add(deps.buildHostedTenantIdentity({ valid: true, customerId: account.customerId }).partition);
    for (const email of account.freeEmails) partitions.add(deps.hashDataIdentity('sso_free', email));
    const counts = [];
    for (const partition of partitions) counts.push(await countPartition(root, partition, signal));
    if (counts.some((row) => row.state === 'partial')) warnings.push('account_counts_partial');
    records.push({ accountId: account.customerId ? text(account.customerId, 128) : [...partitions][0], email: text(account.email, 320), createdAt: account.createdAt, hasActiveKey: account.hasActiveKey, hasCurrentSession: account.hasCurrentSession, possibleDuplicate: account.possibleDuplicate === true, classification: billing.classifyRevenueRecord({ email: account.email, identityEmails: [...(account.sessionEmails || [])] }), partitions: counts });
  }
  stopped(signal);
  const feedback = await countRecords(root, path.join(root, 'feedback-log.jsonl'), signal);
  const lessons = await countRecords(root, path.join(root, 'memory-log.jsonl'), signal);
  if (!feedback.complete || !lessons.complete) warnings.push('legacy_counts_partial');
  return envelope('current_known_accounts', { records, totalKnown: ordered.length, total: inventoryComplete ? ordered.length : null, inventoryComplete, hasMore: route.offset + page.length < ordered.length, nextCursor: route.offset + page.length < ordered.length ? Buffer.from('accounts:' + (route.offset + page.length)).toString('base64url') : null, coverage: 'current_known_accounts_not_lifetime_signups', unattributedLegacy: { feedback, lessons }, projects: { status: 'unavailable', reason: 'project_scope_not_integrated' } }, [...new Set(warnings)]);
}

// Emails people typed into the install page or the CLI subscribe prompt (marketing-install-emails.jsonl, written by
// POST /v1/marketing/install-email). Owner-only, newest first. IP address and user agent stay on the volume.
async function collectLeads(deps, signal) {
  stopped(signal);
  const root = deps.feedbackDir;
  let stream;
  let lines;
  const rows = [];
  let malformedLines = 0;
  let truncated = false;
  try {
    const safe = guardPath(root, path.join(root, 'marketing-install-emails.jsonl'));
    const stat = await fs.promises.lstat(safe);
    if (!stat.isFile()) throw failure('unsafe_path');
    // The ledger is append-only, so a capped read takes its tail: the newest leads stay visible, and the cut-off first line is skipped.
    truncated = stat.size > LOG_LIMIT;
    const start = truncated ? stat.size - LOG_LIMIT : 0;
    stream = fs.createReadStream(safe, { flags: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW, start, end: Math.max(start, stat.size - 1), signal });
    lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
    let skipPartial = truncated;
    for await (const line of lines) {
      stopped(signal);
      if (skipPartial) { skipPartial = false; continue; }
      if (!line.trim()) continue;
      let row;
      try { row = JSON.parse(line); } catch { malformedLines += 1; continue; }
      if (!object(row) || typeof row.email !== 'string') { malformedLines += 1; continue; }
      rows.push(row);
    }
  } catch (error) {
    stopped(signal);
    if (error.code === 'ENOENT') return envelope('install_email_ledger', { records: [], total: 0, uniqueEmails: 0, shown: 0, complete: true });
    return envelope('install_email_ledger', null, ['ledger_unreadable'], 'unavailable');
  } finally { lines?.close(); stream?.destroy(); }
  const uniqueEmails = new Set(rows.map((row) => row.email.trim().toLowerCase())).size;
  const records = rows.slice(-LEADS_SHOWN).reverse().map((row) => ({
    capturedAt: text(row.capturedAt, 40),
    email: text(row.email.trim(), 320),
    source: text(row.source, 64),
    cliVersion: text(row.cliVersion, 32),
    hasInstallId: typeof row.installId === 'string' && row.installId.length > 0,
    classification: billing.classifyRevenueRecord({ email: row.email }),
  }));
  const warnings = [];
  if (malformedLines) warnings.push('malformed_lines');
  if (truncated) warnings.push('ledger_truncated');
  return envelope('install_email_ledger', { records, total: rows.length, uniqueEmails, shown: records.length, malformedLines, complete: !truncated }, warnings);
}

const numericFields = (value, names) => Object.fromEntries(names.map((name) => [name, number(value?.[name])]));
const currencies = (value) => Object.fromEntries(Object.entries(value || {}).filter(([key, amount]) => /^[A-Z]{3}$/.test(key) && Number.isSafeInteger(amount)));
function projectAnalytics(summary) {
  const external = summary.revenue?.external;
  return {
    funnel: { ...numericFields(summary.funnel, ['totalEvents', 'uniqueAcquisitionLeads', 'uniquePaidCustomers', 'excludedSyntheticCheckoutSessions']), stageCounts: numericFields(summary.funnel?.stageCounts, ['acquisition', 'activation', 'paid']), conversionRates: numericFields(summary.funnel?.conversionRates, ['acquisitionToActivation', 'activationToPaid', 'acquisitionToPaid']) },
    signups: numericFields(summary.signups, ['total', 'uniqueLeads', 'emailSignups', 'emailRecords', 'checkoutSessionsCreated']),
    checkoutSessionDepth: { ...numericFields(summary.checkoutSessionDepth, ['sessionsCreated', 'raw', 'identified', 'paymentAttempt', 'paid', 'unresolved', 'qualifiedCheckoutStarts']), basis: summary.checkoutSessionDepth?.basis === 'stripe_session_lookup' ? 'stripe_session_lookup' : 'telemetry_heuristic', lookupStatus: ['ok', 'partial', 'unconfigured', 'unavailable', 'not_requested'].includes(summary.checkoutSessionDepth?.lookupStatus) ? summary.checkoutSessionDepth.lookupStatus : 'unavailable' },
    revenue: { external: { ...numericFields(external, ['paidOrders', 'amountUnknownOrders', 'duplicates']), bookedRevenueByCurrency: currencies(external?.bookedRevenueByCurrency), refundedByCurrency: currencies(external?.refundedByCurrency), excluded: numericFields(external?.excluded, ['internal', 'test', 'unknown']) }, broadAccounting: { ...numericFields(summary.revenue, ['paidOrders', 'paidCustomers', 'amountKnownOrders', 'amountUnknownOrders']), bookedRevenueByCurrency: currencies(summary.revenue?.bookedRevenueByCurrency) } },
    trafficMetrics: numericFields(summary.trafficMetrics, ['visitors', 'sessions', 'pageViews', 'ctaClicks', 'checkoutStarts', 'checkoutPaidConfirmations']),
    attribution: { coverageRate: number(summary.dataQuality?.attributionCoverage) },
    dataQuality: { ...numericFields(summary.dataQuality, ['telemetryCoverage', 'attributionCoverage', 'amountKnownCoverage', 'unreconciledPaidEvents']), telemetryLogTruncated: summary.dataQuality?.telemetryLogTruncated === true, telemetryWindowComplete: summary.dataQuality?.telemetryWindowComplete === true },
    reconciliation: { status: ['ok', 'partial', 'timeout', 'unavailable', 'unconfigured'].includes(summary.reconciliation?.status) ? summary.reconciliation.status : 'unavailable', complete: summary.reconciliation?.complete === true },
    window: '30d',
  };
}

async function collectObservability(deps, signal) {
  stopped(signal);
  let disk = null;
  const warnings = [];
  try {
    const stats = await fs.promises.statfs(guardPath(deps.feedbackDir, deps.feedbackDir));
    disk = { capacityBytes: stats.blocks * stats.bsize, freeBytes: stats.bavail * stats.bsize, usedBytes: (stats.blocks - stats.bfree) * stats.bsize, scope: 'volume_filesystem' };
  } catch { warnings.push('disk_unavailable'); }
  const health = deps.health();
  const snapshot = deps.runtime.snapshot();
  const now = Date.now();
  let events = [];
  let beats = [];
  try {
    events = (await opsLog.readLog(deps.feedbackDir, opsLog.EVENTS_FILE, { now, days: 30, signal })).rows;
    beats = (await opsLog.readLog(deps.feedbackDir, opsLog.HEARTBEAT_FILE, { now, days: 30, signal })).rows.map((row) => row.time);
  } catch (error) { if (error.code === 'collection_timeout') throw error; warnings.push('ops_log_unavailable'); }
  const sha = text(deps.buildMetadata?.buildSha, 64) || text(health.buildSha, 64);
  let commitTitle = null;
  let commitTitleReason = null;
  if (sha && typeof deps.lookupCommitTitle === 'function') {
    try { commitTitle = (await deps.lookupCommitTitle(sha, signal)) || null; } catch { commitTitle = null; }
    if (!commitTitle) commitTitleReason = 'GitHub did not return the commit title.';
  } else if (sha) commitTitleReason = 'The commit title lookup is not set up on this server.';
  const report = opsReport.buildReport({
    now, events, beats, disk,
    speed: typeof deps.runtime.speed === 'function' ? deps.runtime.speed() : null,
    startedAt: snapshot.processStartedAt,
    uptimeSeconds: health.uptime,
    sha, commitTitle, commitTitleReason,
    repo: deps.githubRepo === undefined ? 'IgorGanapolsky/ThumbGate' : deps.githubRepo,
  });
  return envelope('current_process', { ...health, ...snapshot, deployment: { id: text(process.env.RAILWAY_DEPLOYMENT_ID, 128), commit: text(process.env.RAILWAY_GIT_COMMIT_SHA, 64), deployedAt: null, deploymentTimeStatus: 'unavailable', buildGeneratedAt: text(deps.buildMetadata?.generatedAt, 64) }, disk, report }, warnings);
}

const commitTitleCache = new Map();
// The first line of a commit message from GitHub's public API, cached an hour. Returns null on any failure.
async function githubCommitTitle(sha, signal, repo = 'IgorGanapolsky/ThumbGate') {
  if (!/^[0-9a-f]{7,64}$/i.test(sha)) return null;
  const cached = commitTitleCache.get(sha);
  if (cached && Date.now() - cached.at < 3600000) return cached.title;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    signal?.addEventListener?.('abort', () => controller.abort(), { once: true });
    const response = await fetch('https://api.github.com/repos/' + repo + '/commits/' + sha, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'thumbgate-owner-console' }, signal: controller.signal });
    clearTimeout(timer);
    if (!response.ok) return null;
    const body = await response.json();
    const title = text(String(body?.commit?.message || '').split('\n')[0], 200);
    if (title) commitTitleCache.set(sha, { at: Date.now(), title });
    return title;
  } catch { return null; }
}

function deadline(promise, ms, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => finish(reject, failure('collection_timeout'));
    const timer = setTimeout(abort, ms);
    const finish = (fn, value) => { clearTimeout(timer); signal?.removeEventListener('abort', abort); fn(value); };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    Promise.resolve(promise).then((value) => finish(resolve, value), (error) => finish(reject, error));
  });
}

const countMap = (value) => Object.fromEntries(Object.entries(object(value) ? value : {}).filter(([, n]) => Number.isFinite(n)).slice(0, 50).map(([key, n]) => [String(key).slice(0, 64), n]));

// The shared billing summary reads about 97 MB of ledgers on the hosted volume, so it never runs in the request:
// a child process computes it, the result is cached, and tabs that need it say "refreshing" until it lands.
// Telemetry (visitors, page views, clicks, checkouts) never waits for it: it is streamed from the log tail.
const SUMMARY_TTL_MS = 10 * 60 * 1000;
const TELEMETRY_CACHE_MS = 60000;
const SUMMARY_WORKER = `
const admin = require(process.argv[1]);
const billing = require(process.argv[2]);
billing.getBillingSummaryLive({ window: '30d', stripeReconciliationTimeoutMs: 3000 }, { signal: AbortSignal.timeout(60000) }).then((s) => {
  if (!s || s.error) process.exit(2);
  process.stdout.write(JSON.stringify(admin.summaryParts(s)));
  process.exit(0);
}).catch(() => process.exit(3));
`;
let summarySnapshot = { at: 0, value: null, inflight: null, failed: false };
const trafficCache = new Map();

function summaryParts(summary) {
  return {
    analytics: projectAnalytics(summary),
    leads: {
      signups: countMap(summary.signups?.bySource),
      workflowSprint: { total: number(summary.pipeline?.workflowSprintLeads?.total), bySource: countMap(summary.pipeline?.workflowSprintLeads?.bySource) },
      newsletter: { total: number(summary.newsletter?.total), bySource: countMap(summary.newsletter?.bySource) },
      emailSignups: number(summary.signups?.emailSignups),
    },
  };
}

function startSummaryWorker() {
  if (summarySnapshot.inflight) return;
  summarySnapshot.inflight = new Promise((resolve) => {
    require('node:child_process').execFile(process.execPath, ['-e', SUMMARY_WORKER, require.resolve('./owner-admin'), require.resolve('./billing')], { timeout: 90000, maxBuffer: 4 * 1024 * 1024, env: process.env }, (error, stdout) => {
      summarySnapshot.failed = Boolean(error);
      if (!error) { try { summarySnapshot.value = JSON.parse(stdout); summarySnapshot.at = Date.now(); } catch { summarySnapshot.failed = true; } }
      resolve();
    });
  }).finally(() => { summarySnapshot.inflight = null; });
}

async function readSummary(deps, signal) {
  if (deps.getBillingSummaryLive) {
    const injected = await deps.getBillingSummaryLive({ window: '30d', stripeReconciliationTimeoutMs: 8000 }, { signal });
    if (!injected || injected.error) throw failure('analytics_unavailable');
    return { value: summaryParts(injected), state: 'ok', collectedAt: new Date().toISOString() };
  }
  const fresh = summarySnapshot.value && Date.now() - summarySnapshot.at < SUMMARY_TTL_MS;
  if (!fresh) startSummaryWorker();
  // First visit after a restart: wait for the worker a few seconds instead of answering "not ready".
  if (!summarySnapshot.value && summarySnapshot.inflight) {
    await Promise.race([summarySnapshot.inflight, new Promise((resolve) => { const timer = setTimeout(resolve, 7000); timer.unref?.(); })]);
  }
  const state = summarySnapshot.value ? (fresh ? 'ok' : 'stale') : (summarySnapshot.failed ? 'failed' : 'refreshing');
  return { value: summarySnapshot.value, state, collectedAt: summarySnapshot.at ? new Date(summarySnapshot.at).toISOString() : null };
}

// 30 days of site traffic, streamed from the newest end of the telemetry log. Cached for a minute.
async function readTraffic(deps, signal) {
  const ttl = deps.telemetryCacheMs ?? TELEMETRY_CACHE_MS;
  const key = String(deps.feedbackDir);
  const hit = trafficCache.get(key);
  if (ttl > 0 && hit && Date.now() - hit.at < ttl) return hit.value;
  const value = await ownerTelemetry.readTrafficWindow({ feedbackDir: guardPath(deps.feedbackDir, deps.feedbackDir), days: 30, signal, maxBytes: deps.telemetryMaxBytes });
  value.collectedAt = new Date().toISOString();
  if (ttl > 0) trafficCache.set(key, { at: Date.now(), value });
  return value;
}

const cohortCache = new Map();
async function readCohorts(deps, signal) {
  const ttl = deps.telemetryCacheMs ?? TELEMETRY_CACHE_MS;
  const key = String(deps.feedbackDir);
  const hit = cohortCache.get(key);
  if (ttl > 0 && hit && Date.now() - hit.at < ttl) return hit.value;
  const value = await ownerTelemetry.readInstallCohorts({ feedbackDir: guardPath(deps.feedbackDir, deps.feedbackDir), weeks: 8, signal, maxBytes: deps.telemetryMaxBytes });
  if (ttl > 0) cohortCache.set(key, { at: Date.now(), value });
  return value;
}

// Why the Money board used to say "Stripe is busy": every list held one of the account's two read slots for its whole run
// (a 30-day checkout list is about six pages), a read that found both taken failed at once, and a read that timed out kept
// running and kept its slot. Now each page waits for a slot until one shared deadline, a stopped list stops between pages,
// and a block that still fails shows its last good result for five minutes.
const STRIPE_DEADLINE_MS = 8500;
const LAST_GOOD_MS = 5 * 60 * 1000;
const lastGood = new Map();
const pause = (ms, signal) => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms);
  timer.unref?.();
  signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
});

async function withSlot(work, signal) {
  for (;;) {
    stopped(signal);
    try { return await billing.withStripeReadSlot(work, { signal }); } catch (error) {
      if (error?.code !== 'provider_busy') throw error;
      await pause(100, signal);
    }
  }
}

// Pages a Stripe list with starting_after, 100 rows at a time, newest first. `complete` is false when the page cap was hit.
async function listAll({ list, params, keep = () => true, maxPages = 40, signal, until }) {
  const rows = [];
  let after = null;
  for (let page = 0; ; page += 1) {
    stopped(signal);
    if (page >= maxPages) return { rows, complete: false };
    const left = Math.max(1, until - Date.now());
    const result = await deadline(withSlot(() => list({ ...params, limit: 100, ...(after ? { starting_after: after } : {}) }, { timeout: Math.min(8000, left), maxNetworkRetries: 0 }), signal), left, signal);
    if (!Array.isArray(result?.data)) throw failure('provider_unavailable');
    for (const row of result.data) if (keep(row)) rows.push(row);
    if (result.has_more !== true || !result.data.length) return { rows, complete: true };
    after = result.data.at(-1).id;
  }
}

// Monthly recurring revenue by currency from active subscriptions: each item's price times quantity, scaled to one month.
// Discounts and coupons are not applied, so this is list-price MRR. `cancelling` counts subscriptions set to end at period end.
const MONTHS_PER = { day: 12 / 365, week: 12 / 52, month: 1, year: 12 };
function monthlyRecurring(subscriptions) {
  const mrr = {};
  let cancelling = 0;
  let unpriced = 0;
  for (const row of subscriptions) {
    if (row.cancel_at_period_end === true) cancelling += 1;
    for (const item of row.items?.data || []) {
      const price = item.price || {};
      const every = MONTHS_PER[price.recurring?.interval];
      const count = Number.isInteger(price.recurring?.interval_count) && price.recurring.interval_count > 0 ? price.recurring.interval_count : 1;
      if (!every || !Number.isSafeInteger(price.unit_amount) || !/^[a-z]{3}$/i.test(price.currency || '')) { unpriced += 1; continue; }
      const code = price.currency.toUpperCase();
      const quantity = Number.isInteger(item.quantity) && item.quantity > 0 ? item.quantity : 1;
      mrr[code] = (mrr[code] || 0) + (price.unit_amount * quantity) / (every * count);
    }
  }
  for (const code of Object.keys(mrr)) mrr[code] = Math.round(mrr[code]);
  return { mrr, cancelling, unpriced };
}

// The acquisition channel a checkout carried in its metadata (utm source, else source), in one plain lower-case word.
function channelOf(row) {
  const raw = String(row?.metadata?.utmSource || row?.metadata?.source || '').trim().toLowerCase().replace(/[^a-z0-9_.-]+/g, '_').slice(0, 40);
  return raw && raw !== 'unknown' ? raw : 'direct';
}

const thumbgateSession = (row) => /thumbgate/i.test(String(row.success_url || ''));

// The sales story for one checkout session, read from Stripe alone: when, from where, which plan, and how it ended.
// No email, name or customer id leaves this function. The site asks for an email before it creates a session, so an
// email on the session says nothing about what the buyer did at Stripe, and the outcome never claims it does.
const CHECKOUT_OUTCOME_WHY = {
  paid: 'Paid.',
  completed_no_charge: 'Completed with no charge (a free trial or a 100% discount).',
  payment_pending: 'Finished checkout; Stripe has not confirmed the payment yet.',
  not_paid: 'Sent to Stripe checkout and did not pay before it expired. Stripe keeps no reason; a card decline also ends here.',
  open: 'Still open at Stripe; it expires after 24 hours.',
};
const shortText = (value, max = 60) => {
  const text = String(value || '').trim().replace(/[^\w./:@+-]+/g, '_').slice(0, max);
  return text || null;
};
// A referrer that is not a URL (it can be any header text, even an email) is dropped, never echoed.
const hostOf = (value) => { try { return new URL(String(value)).hostname.slice(0, 60) || null; } catch { return null; } };
// billing.js writes 'unknown' when the click carried no attribution; that is a missing value, not a source.
const known = (value) => (value && String(value).trim().toLowerCase() !== 'unknown' ? value : null);
const pathOf = (value) => { try { return new URL(String(value), 'https://thumbgate.ai').pathname.slice(0, 60); } catch { return null; } };
function checkoutOutcome(row) {
  // Stripe marks a $0 trial checkout "paid"; nothing was charged.
  if (row.payment_status === 'paid' && row.amount_total !== 0) return 'paid';
  if (row.status === 'complete' && (row.payment_status === 'no_payment_required' || row.amount_total === 0)) return 'completed_no_charge';
  if (row.status === 'complete') return 'payment_pending';
  if (row.status === 'open') return 'open';
  return 'not_paid';
}
function checkoutLogRow(row, who, evidence = null) {
  const meta = row.metadata || {};
  const outcome = checkoutOutcome(row);
  return {
    createdAt: row.created ? new Date(row.created * 1000).toISOString() : null,
    who,
    evidence,
    source: channelOf(row),
    medium: shortText(meta.utmMedium),
    campaign: shortText(meta.utmCampaign),
    referrerHost: known(meta.referrer) ? hostOf(meta.referrer) : null,
    landingPath: known(meta.landingPage) ? pathOf(meta.landingPage) : null,
    plan: shortText(meta.planId || meta.packId) || (row.mode === 'subscription' ? 'subscription' : row.mode || null),
    amount: Number.isSafeInteger(row.amount_total) ? row.amount_total : null,
    currency: /^[a-z]{3}$/i.test(row.currency || '') ? row.currency.toUpperCase() : null,
    outcome,
    why: CHECKOUT_OUTCOME_WHY[outcome],
  };
}

// Why a Stripe source failed, in words a person can act on. Never a bare "Unknown".
function stripeReason(error) {
  if (/STRIPE_SECRET_KEY is missing/i.test(String(error?.message || ''))) return 'Stripe key missing';
  // The request's own timeout is set to the time left before the shared deadline, so it can fire first: that is the
  // same "no answer in time", not an outage.
  if (error?.code === 'collection_timeout' || error?.code === 'ETIMEDOUT' || /timed? ?out/i.test(String(error?.message || ''))) return 'Stripe did not answer in time';
  if (error?.code === 'provider_busy') return 'Stripe is busy, refresh in a moment';
  return 'Stripe unavailable';
}

const attempt = async (work, reasonOf) => {
  try { return { ok: true, value: await work(), reason: null }; } catch (error) { return { ok: false, value: null, reason: reasonOf(error) }; }
};
const telemetryReason = (error) => (error?.code === 'collection_timeout' ? 'telemetry read timed out' : 'telemetry read failed');

const trafficFields = (read) => ({ visitors: read.traffic.visitors, realVisitors: read.traffic.realVisitors, engagedVisitors: read.traffic.engagedVisitors, browserConfirmedVisitors: read.traffic.browserConfirmedVisitors, botOrInternalVisitors: read.traffic.botOrInternalVisitors, pageViewers: read.traffic.pageViewers, checkoutStartsByType: read.traffic.checkoutStartsByType, sessions: read.traffic.sessions, pageViews: read.traffic.pageViews, ctaClicks: read.traffic.ctaClicks, checkoutStarts: read.traffic.checkoutStarts, checkoutPaidConfirmations: read.traffic.checkoutPaidConfirmations });

const attemptSync = (work) => { try { return work(); } catch { return { status: 'unavailable', reason: 'The key store could not be read.' }; } };

// Payment to access: every purchase that still grants access should have a ThumbGate key that works, and every working paid
// key should trace to a payment. Counts only; no customer id or address leaves this function.
//   - `entitled` is who should hold access now: credit-pack buyers (one year) and active subscribers. Service orders and
//     canceled subscriptions grant no key, so they are not expected to have one.
//   - A key works the way billing.validateApiKey() decides: active, and not a credit pack with no credits left. A used-up
//     credit pack was provisioned, so it is counted apart (`exhaustedCreditKeys`), never as a provisioning failure.
//   - A working paid key with no Stripe match is listed for review, not called wrong: GitHub Marketplace, PayPal and manual
//     grants also make keys.
const isTrialOrFree = (meta) => /free|trial/i.test(String(meta.plan || '') + ' ' + String(meta.tier || '') + ' ' + String(meta.source || ''));
const creditsExhausted = (meta) => meta.remainingCredits !== undefined && meta.remainingCredits !== null && meta.remainingCredits <= 0;
function paymentAccessCheck({ entitled, failing, store, complete = true }) {
  const active = Object.values(store?.keys || {}).filter((meta) => meta && meta.active === true);
  const working = active.filter((meta) => !creditsExhausted(meta));
  const owners = (list) => {
    const out = new Set();
    for (const meta of list) {
      if (meta.customerId) out.add(String(meta.customerId));
      if (meta.customerEmail) out.add(String(meta.customerEmail).toLowerCase());
    }
    return out;
  };
  const provisioned = owners(active);
  const withAccess = owners(working);
  const has = (set, who) => set.has(String(who)) || set.has(String(who).toLowerCase());
  const paidKeys = working.filter((meta) => !isTrialOrFree(meta));
  const paidWithoutAccess = [...entitled].filter((who) => !has(provisioned, who)).length;
  const accessWithoutStripePayment = paidKeys.filter((meta) => !entitled.has(String(meta.customerId || '')) && !entitled.has(String(meta.customerEmail || '').toLowerCase())).length;
  const failingIds = Array.isArray(failing) ? failing.map((row) => row.customer).filter(Boolean) : null;
  const failedPaymentWithAccess = failingIds ? failingIds.filter((who) => has(withAccess, who)).length : null;
  const problems = paidWithoutAccess + (failedPaymentWithAccess || 0);
  return {
    status: problems ? 'needs_review' : accessWithoutStripePayment ? 'review' : 'ok',
    complete: complete && failingIds !== null,
    entitledCustomers: entitled.size,
    activeKeys: working.length,
    activePaidKeys: paidKeys.length,
    activeTrialOrFreeKeys: working.length - paidKeys.length,
    exhaustedCreditKeys: active.length - working.length,
    paidWithoutAccess,
    accessWithoutStripePayment,
    failedPaymentSubscriptions: failingIds ? failingIds.length : null,
    failedPaymentWithAccess,
  };
}

// Money board. Each block fails alone: its fields are null and a plain-words reason is returned beside them.
// Stripe answers paying customers, revenue and checkouts; our own page-view telemetry answers visitors.
async function collectMoney(deps, signal) {
  const ttl = deps.moneyCacheMs ?? MONEY_CACHE_MS;
  if (ttl > 0 && moneyCache && Date.now() - moneyCache.at < ttl) return moneyCache.value;
  const ownerEmails = (deps.getOwnerEmails || require('./bot-detection').getOwnerEmails)();
  const stripe = () => (deps.getStripeClient || billing.getStripeClient)();
  const { countSessions, classifySession, BOT_CHECK_BEGAN_AT, BOT_CHECK_BEGAN_LABEL } = require('./checkout-session-count');
  // A test may move the date; production always uses the date the human-click gate went live.
  const botCheckBeganAt = deps.botCheckBeganAt || BOT_CHECK_BEGAN_AT;
  const botCheckBeganLabel = deps.botCheckBeganAt ? deps.botCheckBeganAt : BOT_CHECK_BEGAN_LABEL;
  const nowSeconds = Math.floor(Date.now() / 1000);

  // One deadline for all of Stripe's reads, shared by every block below.
  const stripeMs = deps.stripeDeadlineMs ?? STRIPE_DEADLINE_MS;
  const until = Date.now() + stripeMs;
  const shared = new AbortController();
  const stopShared = () => shared.abort();
  signal?.addEventListener('abort', stopShared, { once: true });
  const sharedTimer = setTimeout(stopShared, stripeMs);
  if (signal?.aborted) stopShared();
  const keepMs = deps.lastGoodMs ?? LAST_GOOD_MS;
  const staleBlocks = {};
  // A block that fails shows its last good result when that is under five minutes old, and says so.
  const withLastGood = async (key, work) => {
    const run = await attempt(work, stripeReason);
    if (run.ok) { if (keepMs > 0) lastGood.set(key, { at: Date.now(), value: run.value }); return run; }
    const kept = keepMs > 0 ? lastGood.get(key) : null;
    if (kept && Date.now() - kept.at < keepMs) { staleBlocks[key] = kept.at; return { ok: true, value: kept.value, reason: null }; }
    return run;
  };
  const listIt = (list, params, keep, maxPages) => listAll({ list, params, keep, maxPages, signal: shared.signal, until });

  // Two lanes: one lists paid checkouts then subscriptions, the other lists checkout sessions. Each page waits for a free slot.
  const paidAndProLane = (async () => {
    const paidResult = await withLastGood('paid', async () => {
      const result = await listIt((params, options) => stripe().checkout.sessions.list(params, options),
        { status: 'complete', created: { gte: nowSeconds - 365 * 86400 }, expand: ['data.payment_intent.latest_charge.balance_transaction'] },
        (row) => row.status === 'complete' && thumbgateSession(row), 10);
      // Paid and not refunded in full, owner and test purchases excluded. A partial refund comes off the revenue.
      // A $0 trial checkout is not a paying customer; once it converts, its active subscription counts it.
      const charge = (row) => (object(row.payment_intent) && object(row.payment_intent.latest_charge) ? row.payment_intent.latest_charge : null);
      const paid = result.rows.filter((row) => row.payment_status === 'paid' && row.amount_total !== 0 && classifySession(row, { ownerEmails }) !== 'internal' && charge(row)?.refunded !== true);
      const customers = new Set(paid.map((row) => id(row.customer) || String(row.customer_details?.email || row.customer_email || row.id).toLowerCase()));
      const revenue = {};
      const channels = {};
      const counted = new Set();
      const channel = (name) => (channels[name] ||= { paidCustomers: 0, revenue30d: {} });
      // Oldest first, so a customer is credited to the channel of their first paid checkout.
      for (const row of [...paid].sort((a, b) => (a.created || 0) - (b.created || 0))) {
        const who = id(row.customer) || String(row.customer_details?.email || row.customer_email || row.id).toLowerCase();
        if (!counted.has(who)) { counted.add(who); channel(channelOf(row)).paidCustomers += 1; }
      }
      // Stripe's own fee on each 30-day checkout, read from the charge's balance transaction when Stripe returns it.
      const fees = { reportedFees: {}, unreportedCharges: 0, unreportedAmount: {}, subscriptionFirstCharges: {} };
      for (const row of paid) {
        if (!(row.created >= nowSeconds - 30 * 86400) || !Number.isSafeInteger(row.amount_total) || !/^[a-z]{3}$/i.test(row.currency || '')) continue;
        const code = row.currency.toUpperCase();
        const refunded = Number.isSafeInteger(charge(row)?.amount_refunded) ? charge(row).amount_refunded : 0;
        revenue[code] = (revenue[code] || 0) + row.amount_total - refunded;
        const fee = charge(row)?.balance_transaction?.fee;
        if (Number.isSafeInteger(fee)) {
          const feeCode = String(charge(row).balance_transaction.currency || row.currency).toUpperCase();
          fees.reportedFees[feeCode] = (fees.reportedFees[feeCode] || 0) + fee;
        } else { fees.unreportedCharges += 1; fees.unreportedAmount[code] = (fees.unreportedAmount[code] || 0) + row.amount_total; }
        if (row.mode === 'subscription') fees.subscriptionFirstCharges[code] = (fees.subscriptionFirstCharges[code] || 0) + row.amount_total;
        const byChannel = channel(channelOf(row)).revenue30d;
        byChannel[code] = (byChannel[code] || 0) + row.amount_total - refunded;
      }
      // Credit-pack buyers keep access for the pack's life; a subscription checkout's access is checked against active
      // subscriptions instead, and a service order grants no key.
      const grant = deps.resolveCheckoutProvisioningGrant || billing._resolveCheckoutProvisioningGrant;
      const creditPackCustomers = new Set(paid.filter((row) => grant(row).kind === 'credit_pack').map((row) => id(row.customer) || String(row.customer_details?.email || row.customer_email || row.id).toLowerCase()));
      return { customers, creditPackCustomers, revenue, channels, fees, complete: result.complete };
    });
    const proResult = await withLastGood('subscriptions', async () => {
      const result = await listIt((params, options) => stripe().subscriptions.list(params, options), { status: 'active', expand: ['data.customer'] }, () => true, 5);
      const external = result.rows.filter((row) => {
        const email = String(row.customer?.email || '').toLowerCase();
        return !(email && ownerEmails.some((owner) => email === String(owner).toLowerCase()));
      });
      const customers = new Set(external.map((row) => id(row.customer) || String(row.customer?.email || row.id).toLowerCase()));
      // Team starts with a 14-day Stripe trial, so a new Team buyer is `trialing`, not `active`, until day 14. Count those
      // Team trials (and their seats) on their own line; they are never revenue and never a paying customer. A Pro trial is
      // not a Team trial, and a failed trial read leaves the active-subscription numbers above untouched.
      const teamPriceId = billing.CONFIG && billing.CONFIG.STRIPE_PRICE_ID_TEAM_MONTHLY;
      const isTeamItem = (item) => Boolean(item?.price) && ((teamPriceId && item.price.id === teamPriceId) || item.price.lookup_key === 'thumbgate_team_seat_24_monthly');
      let trials = null;
      try {
        const trialing = await listIt((params, options) => stripe().subscriptions.list(params, options), { status: 'trialing', expand: ['data.customer'] },
          (row) => row.status === 'trialing' && (row.items?.data || []).some(isTeamItem) && !ownerEmails.some((owner) => String(row.customer?.email || '').toLowerCase() === String(owner).toLowerCase()), 2);
        const seats = trialing.rows.reduce((sum, row) => sum + (row.items?.data || []).filter(isTeamItem).reduce((n, item) => n + (Number.isInteger(item.quantity) && item.quantity > 0 ? item.quantity : 1), 0), 0);
        trials = { count: trialing.rows.length, seats, complete: trialing.complete };
      } catch { trials = null; }
      return { count: external.length, customers, complete: result.complete, trials, ...monthlyRecurring(external) };
    });
    return [paidResult, proResult];
  })();
  const isOwnerEmail = (email) => Boolean(email) && ownerEmails.some((owner) => String(email).toLowerCase() === String(owner).toLowerCase());
  // Third lane: what subscriptions actually brought in and lost in 30 days. Renewal invoices are the recurring cash the
  // checkout list never sees; cancelled subscriptions are churn.
  const recurringLane = withLastGood('recurring', async () => {
    const since30 = nowSeconds - 30 * 86400;
    const invoices = await listIt((params, options) => stripe().invoices.list(params, options), { status: 'paid', created: { gte: since30 } },
      (row) => row.billing_reason === 'subscription_cycle' && !isOwnerEmail(row.customer_email), 10);
    const renewals = {};
    for (const row of invoices.rows) {
      if (!Number.isSafeInteger(row.amount_paid) || !/^[a-z]{3}$/i.test(row.currency || '')) continue;
      const code = row.currency.toUpperCase();
      renewals[code] = (renewals[code] || 0) + row.amount_paid;
    }
    const cancelled = await listIt((params, options) => stripe().subscriptions.list(params, options), { status: 'canceled', expand: ['data.customer'] },
      (row) => Number(row.canceled_at || row.ended_at) >= since30 && !isOwnerEmail(row.customer?.email), 5);
    // Failed payments: subscriptions Stripe could not charge. Their customer ids feed the payment-to-access check.
    const failing = [];
    let failingComplete = true;
    for (const status of ['past_due', 'unpaid']) {
      const listed = await listIt((params, options) => stripe().subscriptions.list(params, options), { status }, (row) => row.status === status, 2);
      failingComplete &&= listed.complete;
      for (const row of listed.rows) failing.push({ status, customer: id(row.customer) });
    }
    return { renewals, renewalCount: invoices.rows.length, churned: cancelled.rows.length, churnedMrr: monthlyRecurring(cancelled.rows).mrr, failing, complete: invoices.complete && cancelled.complete && failingComplete };
  });
  let paidAndPro; let sessionRun; let trafficRun; let summaryRun; let recurringRun;
  try {
    [paidAndPro, sessionRun, trafficRun, summaryRun, recurringRun] = await Promise.all([
      paidAndProLane,
      withLastGood('checkouts', async () => {
        const result = await listIt((params, options) => stripe().checkout.sessions.list(params, options), { created: { gte: nowSeconds - 30 * 86400 } }, thumbgateSession, 40);
        const since7 = nowSeconds - 7 * 86400;
        // Sessions made before the bot check carry no user-agent class, so they are reported apart from the ones after it.
        const botCheckSeconds = Date.parse(botCheckBeganAt) / 1000;
        const beforeBotCheck = (row) => Boolean(row.created) && row.created < botCheckSeconds;
        const classified = result.rows.filter((row) => row.metadata?.uaClass && row.created).map((row) => row.created);
        const startsByChannel = {};
        const log = [];
        const evidenceCounts = {};
        const evidence = require('./bot-detection').labelCheckouts(result.rows, (row) => classifySession(row, { ownerEmails }));
        for (const row of result.rows) {
          const kind = classifySession(row, { ownerEmails });
          const seen = evidence.get(row);
          evidenceCounts[seen.label] = (evidenceCounts[seen.label] || 0) + 1;
          if (['bot', 'internal'].includes(kind)) {
            // An AI agent may be shopping for a person, so it is listed, paid or not, but never counted as a start.
            if (['ai_agent', 'buyer'].includes(seen.label)) log.push(checkoutLogRow(row, seen.label, seen));
            continue;
          }
          startsByChannel[channelOf(row)] = (startsByChannel[channelOf(row)] || 0) + 1;
          log.push(checkoutLogRow(row, kind === 'human' ? 'person' : 'not_classified', seen));
        }
        log.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
        return {
          startsByChannel,
          log: log.slice(0, CHECKOUT_LOG_MAX),
          logTotal: log.length,
          evidenceCounts,
          d30: countSessions(result.rows, { ownerEmails }),
          d7: countSessions(result.rows.filter((row) => !row.created || row.created >= since7), { ownerEmails }),
          before: countSessions(result.rows.filter(beforeBotCheck), { ownerEmails }),
          since: countSessions(result.rows.filter((row) => !beforeBotCheck(row)), { ownerEmails }),
          firstClassifiedAt: classified.length ? new Date(Math.min(...classified) * 1000).toISOString() : null,
          complete: result.complete,
        };
      }),
      attempt(() => readTraffic(deps, signal), telemetryReason),
      attempt(() => readSummary(deps, signal), () => 'lead ledgers failed'),
      recurringLane,
    ]);
  } finally {
    clearTimeout(sharedTimer);
    signal?.removeEventListener('abort', stopShared);
    stopShared();
  }
  const [paidRun, proRun] = paidAndPro;

  const parts = summaryRun.value?.value || null;
  const leadsReason = parts ? null : summaryRun.ok && summaryRun.value.state === 'refreshing' ? 'lead ledgers still calculating, refresh in a minute' : 'lead ledgers failed';
  const trafficRead = trafficRun.value;
  const trafficReason = !trafficRun.ok ? trafficRun.reason : trafficRead.empty ? 'telemetry store empty' : null;
  const paid = paidRun.value;
  const sessions = sessionRun.value;
  const sessionBuckets = (counts) => (counts ? {
    started: counts.started,
    human: counts.nonCrawlerStarted,
    completedHuman: counts.nonCrawlerCompleted,
    paidHuman: counts.nonCrawlerPaid,
    bot: counts.excluded.bot,
    notClassified: counts.excluded.unclassified + counts.excluded.unknownUa,
    internal: counts.excluded.internal,
  } : null);
  const bothStripe = paid && proRun.value;
  const access = bothStripe ? attemptSync(() => paymentAccessCheck({
    entitled: new Set([...(paid.creditPackCustomers || []), ...proRun.value.customers]),
    failing: recurringRun.ok ? recurringRun.value.failing : null,
    store: (deps.loadKeyStore || billing.loadKeyStore)(),
    complete: paid.complete && proRun.value.complete,
  })) : null;
  // The checkout panel: sessions with no bot check on record come first, then people, bots and owner only for sessions
  // created after the bot check began, then the gap between the site's own start events and Stripe's sessions.
  const checkoutBotCheck = (counts, traffic) => {
    if (!counts) return null;
    const stripeSessions = counts.d30.started;
    const siteStarts = traffic ? traffic.traffic.checkoutStarts : null;
    const difference = siteStarts === null ? null : siteStarts - stripeSessions;
    return {
      window: '30d',
      botCheckBeganAt,
      botCheckBeganLabel,
      firstClassifiedAt: counts.firstClassifiedAt,
      notClassified: sessionBuckets(counts.d30).notClassified,
      beforeBotCheck: sessionBuckets(counts.before),
      sinceBotCheck: sessionBuckets(counts.since),
      siteVersusStripe: siteStarts === null ? null : {
        siteStarts,
        siteStartsByType: traffic.traffic.checkoutStartsByType || {},
        stripeSessions,
        difference,
        status: difference === 0 ? 'match' : 'unexplained',
        reason: difference === 0 ? 'The two counts match.'
          : 'Unexplained. The site count adds up four kinds of start events (listed here); Stripe counts the sessions it created. They are not matched one to one, so the gap is not itemised.',
      },
    };
  };
  // When each source was last read. A block showing its last good value reports that older time and `stale: true`.
  const blockTime = (key) => ({ collectedAt: new Date(staleBlocks[key] || Date.now()).toISOString(), stale: Object.hasOwn(staleBlocks, key) });
  const freshness = {
    paid: blockTime('paid'),
    subscriptions: blockTime('subscriptions'),
    checkouts: blockTime('checkouts'),
    recurring: blockTime('recurring'),
    traffic: { collectedAt: trafficRead?.collectedAt || null, stale: false },
    leads: { collectedAt: summaryRun.value?.collectedAt || null, stale: summaryRun.value?.state === 'stale' },
    displayRefreshedAt: new Date().toISOString(),
    telemetryCacheSeconds: Math.round((deps.telemetryCacheMs ?? TELEMETRY_CACHE_MS) / 1000),
    billingSummaryCacheSeconds: SUMMARY_TTL_MS / 1000,
  };
  const data = {
    windows: { revenue: '30d', checkouts: '7d', traffic: '30d', leads: '30d' },
    freshness,
    // Counted straight from Stripe: people with a paid, unrefunded checkout in the past year plus active subscribers, once each.
    payingCustomers: bothStripe ? new Set([...paid.customers, ...proRun.value.customers]).size : null,
    payingCustomersSource: 'stripe',
    payingCustomersBasis: bothStripe ? (paid.complete && proRun.value.complete ? 'stripe_paid_and_active' : 'stripe_paid_and_active_partial') : 'unavailable',
    activePro: proRun.value ? proRun.value.count : null,
    mrr: proRun.value ? proRun.value.mrr : null,
    mrrBasis: proRun.value ? (proRun.value.complete && !proRun.value.unpriced ? 'stripe_active_subscription_list_prices' : 'stripe_active_subscription_list_prices_partial') : 'unavailable',
    cancellingAtPeriodEnd: proRun.value ? proRun.value.cancelling : null,
    // Team trials (14 days, card optional until day 14): shown apart from revenue and paying customers.
    teamTrials: proRun.value && proRun.value.trials ? proRun.value.trials.count : null,
    teamTrialSeats: proRun.value && proRun.value.trials ? proRun.value.trials.seats : null,
    // The trial read stops after 200 trialing subscriptions; past that the Team counts are a lower bound.
    teamTrialsBasis: proRun.value && proRun.value.trials ? (proRun.value.trials.complete ? 'stripe_trialing_subscriptions' : 'stripe_trialing_subscriptions_first_200_only') : 'unavailable',
    // Churn: subscriptions cancelled in 30 days against those plus the ones still active.
    recurring30d: recurringRun.ok ? {
      renewalRevenue: recurringRun.value.renewals,
      renewalInvoices: recurringRun.value.renewalCount,
      churnedSubscriptions: recurringRun.value.churned,
      churnedMrr: recurringRun.value.churnedMrr,
      failedPaymentSubscriptions: recurringRun.value.failing.length,
      churnRate: proRun.value && proRun.value.count + recurringRun.value.churned > 0 ? Math.round((recurringRun.value.churned / (proRun.value.count + recurringRun.value.churned)) * 1000) / 1000 : null,
      complete: recurringRun.value.complete,
    } : null,
    // One row per channel: checkout sessions started in 30 days (bots and owner left out), paying customers credited to
    // the channel of their first paid checkout in the past year, and 30-day checkout revenue.
    channels: paid || sessions ? Object.entries([...new Set([...Object.keys(paid?.channels || {}), ...Object.keys(sessions?.startsByChannel || {})])].reduce((out, name) => {
      out[name] = { checkoutStarts30d: sessions ? sessions.startsByChannel[name] || 0 : null, paidCustomers: paid ? paid.channels[name]?.paidCustomers || 0 : null, revenue30d: paid ? paid.channels[name]?.revenue30d || {} : null };
      return out;
    }, {})).map(([channel, row]) => ({ channel, ...row })).sort((a, b) => (b.paidCustomers || 0) - (a.paidCustomers || 0) || (b.checkoutStarts30d || 0) - (a.checkoutStarts30d || 0)).slice(0, 25) : null,
    usage30d: trafficReason ? null : (trafficRead.usage || null),
    weekOverWeek: trafficReason ? null : (trafficRead.weeks || null),
    activeProBasis: proRun.value ? (proRun.value.complete ? 'stripe_active_subscriptions_excluding_owner' : 'stripe_active_subscriptions_first_100_only') : 'unavailable',
    revenueLast30Days: paid ? paid.revenue : null,
    paymentFees30d: paid ? paid.fees : null,
    paymentAccess: access,
    revenueBasis: 'stripe_paid_checkouts_after_refunds',
    // Each checkout session in 30 days, newest first (bots and owner left out): source, plan and outcome, from Stripe.
    checkoutLog30d: sessions ? { rows: sessions.log, evidenceCounts: sessions.evidenceCounts, total: sessions.logTotal, shown: sessions.log.length, complete: sessions.complete !== false } : null,
    checkouts7d: sessionBuckets(sessions?.d7),
    checkouts30d: sessionBuckets(sessions?.d30),
    checkoutBotCheck: checkoutBotCheck(sessions, trafficReason ? null : trafficRead),
    traffic30d: trafficReason ? null : { ...trafficFields(trafficRead), partial: trafficRead.partial },
    leadsBySource: parts ? parts.leads : null,
    reasons: {
      payingCustomers: bothStripe ? null : (paidRun.reason || proRun.reason),
      activePro: proRun.value ? null : proRun.reason,
      mrr: proRun.value ? null : proRun.reason,
      recurring: recurringRun.ok ? null : recurringRun.reason,
      revenue: paid ? null : paidRun.reason,
      checkouts: sessions ? null : sessionRun.reason,
      visitors: trafficReason,
      leads: leadsReason,
    },
    notes: ['Every started checkout is counted once: real people, bots, not classified, or owner and test.', 'Sessions created before the bot check carry no browser class, so they are counted as not classified.'],
  };
  const staleLabel = { paid: 'paying customers and revenue', subscriptions: 'active subscriptions', checkouts: 'checkout counts', recurring: 'renewals and churn' };
  for (const [key, at] of Object.entries(staleBlocks)) {
    const minutes = Math.max(1, Math.round((Date.now() - at) / 60000));
    data.notes.push(`Showing the last good ${staleLabel[key]} from ${minutes} minute${minutes === 1 ? '' : 's'} ago, because Stripe did not answer this time.`);
  }
  if (sessions && sessions.complete === false) data.notes.push('The 30-day checkout list was cut short at 4,000 sessions, so the 30-day counts are a lower bound.');
  if (data.teamTrialsBasis === 'stripe_trialing_subscriptions_first_200_only') data.notes.push('Only the first 200 trialing subscriptions were read, so the Team trial and seat counts are a lower bound.');
  const warnings = [];
  if (Object.keys(staleBlocks).length) warnings.push('showing_last_good_stripe_numbers');
  if (sessions && sessions.complete === false) warnings.push('checkout_list_partial');
  if (data.teamTrialsBasis === 'stripe_trialing_subscriptions_first_200_only') warnings.push('team_trial_list_partial');
  if (!paidRun.ok) warnings.push('paid_checkout_list_unavailable');
  if (!sessionRun.ok) warnings.push('checkout_list_unavailable');
  if (!proRun.ok) warnings.push('subscription_list_unavailable');
  if (!recurringRun.ok) warnings.push('renewal_and_churn_unavailable');
  if (trafficReason) warnings.push('telemetry_unavailable');
  if (leadsReason) warnings.push('leads_unavailable');
  const failed = [paidRun, sessionRun, proRun].filter((run) => !run.ok).length;
  const value = envelope('stripe_and_telemetry', data, warnings, failed === 3 && trafficReason ? 'unavailable' : warnings.length ? 'partial' : 'ok');
  if (ttl > 0 && warnings.length === 0) moneyCache = { at: Date.now(), value };
  return value;
}

// Analytics: 30 days of traffic streamed from the telemetry tail (never refused for size), a daily series, and the
// billing totals from the cached child-process summary when it is ready.
async function collectAnalytics(deps, signal) {
  const [trafficRun, summaryRun, cohortRun] = await Promise.all([
    attempt(() => readTraffic(deps, signal), telemetryReason),
    attempt(() => readSummary(deps, signal), () => 'billing totals failed'),
    attempt(() => readCohorts(deps, signal), telemetryReason),
  ]);
  const parts = summaryRun.value?.value || null;
  const trafficRead = trafficRun.value;
  if (!trafficRun.ok && !parts) throw Object.assign(new Error('analytics_unavailable'), { code: trafficRun.reason === 'telemetry read timed out' ? 'collection_timeout' : 'analytics_unavailable' });
  const data = parts?.analytics ? { ...parts.analytics } : { window: '30d' };
  const hasTraffic = trafficRun.ok && !trafficRead.empty;
  data.trafficMetrics = hasTraffic ? trafficFields(trafficRead) : (data.trafficMetrics || null);
  data.daily = hasTraffic ? trafficRead.daily : [];
  data.usage = hasTraffic ? (trafficRead.usage || null) : null;
  data.weekOverWeek = hasTraffic ? (trafficRead.weeks || null) : null;
  data.cohorts = cohortRun.ok ? cohortRun.value : null;
  data.dataQuality = { ...(data.dataQuality || {}), telemetryWindowComplete: hasTraffic ? !trafficRead.partial : false, telemetryBytesRead: trafficRead ? trafficRead.bytesRead : 0, telemetrySizeBytes: trafficRead ? trafficRead.size : 0 };
  const warnings = [];
  if (data.reconciliation && (data.reconciliation.status !== 'ok' || !data.reconciliation.complete)) warnings.push('stripe_reconciliation_' + data.reconciliation.status);
  if (!parts) warnings.push(summaryRun.ok && summaryRun.value.state === 'refreshing' ? 'billing_totals_refreshing' : 'billing_totals_unavailable');
  if (!hasTraffic) warnings.push(trafficRun.ok ? 'telemetry_store_empty' : 'telemetry_unavailable');
  else if (trafficRead.partial) warnings.push('telemetry_incomplete');
  return envelope('telemetry_tail_and_billing_summary_30d', data, warnings);
}

// Visitor behavior from Microsoft Clarity's Data Export API (sessions, rage and dead clicks, scroll, top pages and
// sources). Lights up once THUMBGATE_CLARITY_API_TOKEN is set; until then it says what is missing, never a zero.
async function collectBehavior(deps, signal) {
  const result = await (deps.collectClarity || clarity.collectClarity)({ feedbackDir: deps.feedbackDir, signal });
  return envelope('microsoft_clarity_export_24h', result.data, result.warnings);
}

// Sources: one tile per place a number comes from, each with the time of its last event and a plain state.
//   ok              this server read an event time from its own first-party log
//   no_data_yet     this server reads the source and has seen no event in the window
//   not_read_here   the tag is on the site, but this server does not read that vendor's numbers: no time, no count,
//                   open the vendor's own dashboard (no key is held in the browser or invented here)
//   not_installed   the tag is not in the site files
//   unavailable     the first-party log could not be read; no zero is implied
// Never a made-up number: a tile with nothing to show says so.
const CLARITY_DASHBOARD = 'https://clarity.microsoft.com/projects/view/zjaflwztgq/gettingstarted';
const PLAUSIBLE_DASHBOARD = 'https://plausible.io/thumbgate.ai';
const GA_DASHBOARD = 'https://analytics.google.com/analytics/web/';
const FUNNEL_STAGES = Object.freeze([
  { id: 'visitor', label: 'Visitor (landing page view)', events: ['landing_page_view'], cli: false },
  { id: 'install', label: 'Install (CLI init)', events: ['cli_init'], cli: true },
  { id: 'first_block', label: 'First block (a gate stopped a tool call)', events: ['first_block', 'first_blocked_tool_call'], cli: true },
  { id: 'pro_checkout_click', label: 'Pro checkout click', events: ['checkout_start', 'pro_checkout_start'], cli: false },
]);

function readSiteFile(publicDir, name) {
  try { return fs.readFileSync(path.join(publicDir, name), 'utf8'); } catch { return null; }
}

function siteTags(deps) {
  const publicDir = deps.publicDir || path.join(__dirname, '..', 'public');
  const home = readSiteFile(publicDir, 'index.html');
  const env = deps.env || process.env;
  const gaId = String(env.THUMBGATE_GA_MEASUREMENT_ID || '').trim();
  // The Clarity tag is added to public pages by the server (scripts/clarity.js), so it is read from there, not from files.
  const clarityId = clarity.resolveClarityProjectId(env);
  return {
    readable: home !== null,
    plausible: home !== null && /plausible\.io\/js\//.test(home),
    googleAnalytics: home !== null && home.includes('__GA_BOOTSTRAP__') && /^G-[A-Z0-9]{6,14}$/.test(gaId) ? gaId : null,
    clarity: clarityId || null,
  };
}

async function collectSources(deps, signal) {
  const warnings = [];
  const tags = siteTags(deps);
  if (!tags.readable) warnings.push('site_files_unreadable');
  const last = new Map(FUNNEL_STAGES.map((stage) => [stage.id, { at: null, count: 0 }]));
  const byEvent = new Map();
  for (const stage of FUNNEL_STAGES) for (const event of stage.events) byEvent.set(event, stage);
  let scanned = null;
  try {
    scanned = await ownerTelemetry.scanTelemetry({
      feedbackDir: guardPath(deps.feedbackDir, deps.feedbackDir), days: 30, signal, maxBytes: deps.telemetryMaxBytes,
      onEntry: (entry, time) => {
        const stage = byEvent.get(String(entry.eventType || entry.event || '').toLowerCase());
        if (!stage) return;
        // Bot, internal and test traffic is left out, and so are the owner's own and build-server installs.
        if (entry.isBotTraffic === true || entry.isInternal === true || entry.isTest === true) return;
        if (stage.cli && ['owner', 'ci'].includes(String(entry.visitorType || '').toLowerCase())) return;
        const seen = last.get(stage.id);
        seen.count += 1;
        if (seen.at === null || time > seen.at) seen.at = time;
      },
    });
  } catch (error) {
    if (error.code === 'collection_timeout') throw error;
    warnings.push('telemetry_unavailable');
  }
  if (scanned?.partial) warnings.push('telemetry_incomplete');
  if (scanned?.empty) warnings.push('telemetry_store_empty');
  const readable = Boolean(scanned);
  const funnel = FUNNEL_STAGES.map((stage) => {
    const seen = last.get(stage.id);
    const base = { id: stage.id, label: stage.label, group: 'funnel', source: 'first_party_log_30d', dashboardUrl: null };
    if (!readable) return { ...base, status: 'unavailable', lastEventAt: null, count30d: null, note: 'The first-party log could not be read, so nothing is shown.' };
    if (seen.at === null) return { ...base, status: 'no_data_yet', lastEventAt: null, count30d: null, note: scanned.partial ? 'No event found in the part of the log that was read (the 30-day window was not read in full).' : 'No event in the last 30 days (bot, internal, test, owner and build-server traffic left out).' };
    return { ...base, status: 'ok', lastEventAt: new Date(seen.at).toISOString(), count30d: seen.count, note: scanned.partial ? 'Count is a lower bound: the 30-day window was not read in full.' : 'Last event this server recorded (bot, internal, test, owner and build-server traffic left out).' };
  });
  const vendor = (id, label, installed, detail, dashboardUrl) => ({
    id, label, group: 'analytics', source: 'site_files', dashboardUrl,
    status: installed ? 'not_read_here' : 'not_installed', lastEventAt: null, count30d: null,
    note: installed
      ? `${detail} This server does not read ${label}'s numbers, so there is no event time here (no data yet on this page). Open its own dashboard.`
      : `${label} is not in the site files.`,
  });
  const analytics = [
    vendor('plausible', 'Plausible', tags.plausible, 'The Plausible script is on the site pages.', PLAUSIBLE_DASHBOARD),
    vendor('google_analytics', 'Google Analytics', Boolean(tags.googleAnalytics), tags.googleAnalytics ? `Measurement ID ${tags.googleAnalytics} is injected into the marketing pages.` : '', GA_DASHBOARD),
    vendor('clarity', 'Microsoft Clarity', Boolean(tags.clarity), tags.clarity ? `Project ${tags.clarity} loads on the public marketing pages (never on /admin or signed-in pages).` : '', CLARITY_DASHBOARD),
  ];
  return envelope('site_files_and_first_party_log_30d', { tiles: [...analytics, ...funnel], windowDays: 30 }, warnings);
}

// Unit economics: delivery cost per active install and per paying customer, contribution per plan, payment-to-access.
function economicsFrom(money, deps) {
  const meter = (deps.readCostMeter || ((options) => costMeter.readWindow(options)))({ feedbackDir: deps.feedbackDir, days: 30 });
  return unitEconomics.computeUnitEconomics({ money, usage: money?.usage30d || null, meter, costs: deps.unitCosts || unitEconomics.loadUnitCosts() });
}

async function collectEconomics(deps, signal) {
  const moneyRun = await attempt(() => collectMoney(deps, signal), () => 'Money collection failed');
  const money = moneyRun.ok ? moneyRun.value.data : null;
  const data = economicsFrom(money, deps);
  data.paymentAccess = money?.paymentAccess || null;
  data.firstValue = money?.usage30d ? { activeInstalls30d: money.usage30d.activeInstalls30d, initsInWindow: money.usage30d.initsInWindow, firstValueInstalls: money.usage30d.firstValueInstalls ?? null, timeToFirstValue: money.usage30d.timeToFirstValue || null } : null;
  const warnings = [];
  if (!money) warnings.push('money_unavailable');
  if (data.status !== 'ok') warnings.push('costs_partial');
  return envelope('unit_economics_30d', data, warnings);
}

// One metric of the read-only summary: its value, where it came from, when that source was read, and one of these states:
//   ok            a number from a source that answered in full
//   verified_zero a zero from a source that answered in full
//   partial       a number from a source that answered only in part (a lower bound)
//   stale         the last good value, with lastVerifiedAt; the source failed this time
//   unavailable   the source failed and there is no earlier value
//   unresolved    the source answered but the metric cannot be settled yet (still calculating)
function metric(label, value, { source, collectedAt = null, reason = null, partial = false, stale = false, unresolved = false }) {
  const missing = value === null || value === undefined;
  let status = 'ok';
  if (missing) status = unresolved ? 'unresolved' : 'unavailable';
  else if (stale) status = 'stale';
  else if (partial) status = 'partial';
  else if (value === 0) status = 'verified_zero';
  const out = { label, value: missing ? null : value, source, collectedAt, status };
  if (reason && (missing || stale || partial)) out.reason = reason;
  if (stale && !missing) out.lastVerifiedAt = collectedAt;
  return out;
}

// GET /v1/admin/summary: the numbers the Money and Analytics tabs show, as JSON an agent can read instead of scraping HTML.
async function collectSummary(deps, signal) {
  const [moneyRun, analyticsRun] = await Promise.all([
    attempt(() => collectMoney(deps, signal), () => 'Money collection failed'),
    attempt(() => collectAnalytics(deps, signal), () => 'Analytics collection failed'),
  ]);
  const money = moneyRun.ok ? moneyRun.value.data : null;
  const analytics = analyticsRun.ok ? analyticsRun.value.data : null;
  const why = money?.reasons || {};
  const fresh = money?.freshness || {};
  const refreshed = money?.freshness?.displayRefreshedAt || new Date().toISOString();
  const stripeOpts = (key, reason) => ({ source: 'stripe', collectedAt: fresh[key]?.collectedAt || null, stale: Boolean(fresh[key]?.stale), reason });
  const trafficOpts = { source: 'site_telemetry', collectedAt: fresh.traffic?.collectedAt || null, reason: why.visitors, partial: money?.traffic30d?.partial === true };
  const leadOpts = { source: 'lead_ledgers', collectedAt: fresh.leads?.collectedAt || null, reason: why.leads, stale: Boolean(fresh.leads?.stale), unresolved: /still calculating/i.test(why.leads || '') };
  const fields = {};
  const add = (key, label, value, options) => { fields[key] = metric(label, value, options); };
  const buckets = (prefix, label, block, reason) => {
    for (const [name, words] of [['started', 'started'], ['human', 'browser-classified'], ['bot', 'bot-classified'], ['notClassified', 'with insufficient classification evidence'], ['internal', 'owner and test']]) add(`${prefix}.${name}`, `Checkout sessions ${words} (${label})`, block ? block[name] : null, stripeOpts('checkouts', why.checkouts));
  };

  if (money) {
    add('money.paying_customers', 'Paying customers', money.payingCustomers, { ...stripeOpts('paid', why.payingCustomers), partial: money.payingCustomersBasis === 'stripe_paid_and_active_partial' });
    add('money.active_pro', 'Active paid subscriptions (Pro and Team)', money.activePro, { ...stripeOpts('subscriptions', why.activePro), partial: money.activeProBasis === 'stripe_active_subscriptions_first_100_only' });
    // collectMoney reads completed Checkout Sessions only, so this is first-charge revenue; renewal invoices never appear in it.
    add('money.mrr', 'Monthly recurring revenue at list price, by currency (active Stripe subscriptions)', money.mrr, { ...stripeOpts('subscriptions', why.mrr), partial: money.mrrBasis === 'stripe_active_subscription_list_prices_partial' });
    const trialOpts = { ...stripeOpts('subscriptions', why.activePro), partial: money.teamTrialsBasis === 'stripe_trialing_subscriptions_first_200_only' };
    add('money.team_trials', 'Team trials in progress (not revenue until the day-14 charge)', money.teamTrials, trialOpts);
    add('money.team_trial_seats', 'Seats in Team trials', money.teamTrialSeats, trialOpts);
    add('money.cancelling_at_period_end', 'Active subscriptions set to cancel at period end', money.cancellingAtPeriodEnd, stripeOpts('subscriptions', why.mrr));
    add('money.revenue_30d', 'One-time checkout revenue, past 30 days, by currency (completed Checkout Sessions after refunds)', money.revenueLast30Days, stripeOpts('paid', why.revenue));
    const recurring = money.recurring30d;
    const recurringOpts = { ...stripeOpts('recurring', why.recurring), partial: recurring ? recurring.complete === false : false };
    add('money.subscription_invoices_30d', 'Subscription renewal revenue, past 30 days, by currency (paid renewal invoices)', recurring ? recurring.renewalRevenue : null, recurringOpts);
    add('money.churned_subscriptions_30d', 'Subscriptions cancelled in the past 30 days', recurring ? recurring.churnedSubscriptions : null, recurringOpts);
    const noSubscriptions = recurring && recurring.churnRate === null;
    add('money.churn_rate_30d', 'Subscription churn, past 30 days (cancelled ÷ cancelled plus active)', recurring ? recurring.churnRate : null, noSubscriptions ? { ...recurringOpts, unresolved: true, reason: 'No active or cancelled subscriptions, so there is no rate' } : recurringOpts);
    buckets('money.checkouts_7d', '7 days', money.checkouts7d);
    buckets('money.checkouts_30d', '30 days', money.checkouts30d);
    const panel = money.checkoutBotCheck;
    add('money.checkout_bot_check', 'Checkout sessions split at the bot check (30 days)', panel, stripeOpts('checkouts', why.checkouts));
    add('money.signups_by_source', 'Signups by source', money.leadsBySource?.signups ?? null, leadOpts);
    add('money.workflow_sprint_leads', 'Setup Sprint leads', money.leadsBySource?.workflowSprint ?? null, leadOpts);
    add('money.newsletter', 'Newsletter signups', money.leadsBySource?.newsletter ?? null, leadOpts);
    add('money.payment_access', 'Payment to access check: entitled customers (active subscription or credit pack) without a key, working paid keys without a Stripe payment, failed payments still holding a working key', money.paymentAccess || null, stripeOpts('paid', why.payingCustomers));
    const econ = economicsFrom(money, deps);
    const econOpts = { source: 'cost_meter_and_stripe', collectedAt: refreshed, partial: econ.status !== 'ok', reason: econ.reasons?.hosting || null };
    add('economics.delivery_cost_30d_usd', 'Cost to deliver the service, past 30 days, US dollars (hosting, email, payment fees, fixed)', econ.delivery?.totalUsd ?? null, econOpts);
    add('economics.cost_per_active_install_usd', 'Hosting, email and fixed cost per active CLI install, past 30 days, US dollars', econ.perActiveInstallUsd ?? null, { ...econOpts, reason: econ.reasons?.activeInstalls || econOpts.reason });
    add('economics.cost_per_paying_customer_usd', 'Delivery cost per paying customer, past 30 days, US dollars', econ.perPayingCustomerUsd ?? null, { ...econOpts, reason: econ.reasons?.payingCustomers || econOpts.reason });
    add('economics.contribution_30d', 'Revenue minus delivery cost, past 30 days, US dollars', econ.contribution || null, econOpts);
    add('economics.plans', 'Contribution per sale for each plan, US dollars', econ.plans || null, econOpts);
  }
  const traffic = analytics?.trafficMetrics || money?.traffic30d || null;
  const trafficField = (key, label, name) => add(key, label, traffic ? traffic[name] ?? null : null, trafficOpts);
  trafficField('traffic.visitor_identifiers_all_30d', 'All observed visitor identifiers (30 days)', 'visitors');
  if (money?.traffic30d) add('traffic.visitor_identifiers_excluding_flagged_30d', 'Observed visitor identifiers, excluding bot, internal and test (30 days)', money.traffic30d.realVisitors, trafficOpts);
  if (money?.traffic30d) add('traffic.engaged_visitors_30d', 'Visitor ids with two or more events or any click, excluding bot, internal and test (30 days)', money.traffic30d.engagedVisitors, trafficOpts);
  trafficField('traffic.landing_page_views_30d', 'Landing page views (30 days)', 'pageViews');
  trafficField('traffic.cta_clicks_30d', 'Call to action clicks (30 days)', 'ctaClicks');
  trafficField('traffic.checkout_starts_30d', 'Checkout starts seen on the site (30 days)', 'checkoutStarts');
  trafficField('traffic.paid_confirmations_30d', 'Paid confirmations (30 days)', 'checkoutPaidConfirmations');
  const usage = analytics?.usage || money?.usage30d || null;
  const usageField = (key, label, name) => add(key, label, usage ? usage[name] ?? null : null, trafficOpts);
  usageField('usage.active_installs_7d', 'CLI installs active in the past 7 days (owner and CI excluded)', 'activeInstalls7d');
  usageField('usage.active_installs_30d', 'CLI installs active in the past 30 days (owner and CI excluded)', 'activeInstalls30d');
  usageField('usage.activated_installs_30d', 'Active installs that captured feedback (30 days)', 'activatedInstalls');
  usageField('usage.returning_installs_30d', 'Active installs seen on 2 or more days (30 days)', 'returningInstalls');
  usageField('usage.first_value_installs_30d', 'Installs whose first real gate block arrived in the past 30 days', 'firstValueInstalls');
  usageField('usage.time_to_first_value', 'Minutes from install to first real gate block (median and 75th percentile)', 'timeToFirstValue');
  add('usage.install_cohorts_8w', 'Weekly CLI install cohorts and how many came back each later week (8 weeks)', analytics?.cohorts?.cohorts ?? null, { ...trafficOpts, partial: analytics?.cohorts?.partial === true });
  if (money) add('money.channels', 'Checkout starts (30 days), paying customers (first paid checkout, 1 year) and revenue (30 days) by channel', money.channels, stripeOpts('paid', why.revenue));
  add('traffic.week_over_week', 'Past 7 days against the 7 days before', analytics?.weekOverWeek || money?.weekOverWeek || null, trafficOpts);
  add('traffic.daily_30d', 'Daily traffic, past 30 days', analytics ? analytics.daily : null, trafficOpts);
  const billingOpts = { source: 'billing_summary', collectedAt: fresh.leads?.collectedAt || null, reason: analyticsRun.ok ? null : analyticsRun.reason, unresolved: !analytics?.signups };
  add('analytics.email_signups', 'Email signups', analytics?.signups?.emailSignups ?? null, billingOpts);
  // Ledger totals remain useful evidence when the provider reconciliation is
  // incomplete, but a zero must not be promoted to a verified provider zero.
  const reconciliationComplete = analytics?.reconciliation?.status === 'ok' && analytics.reconciliation.complete === true;
  const revenueOpts = { ...billingOpts, partial: Boolean(analytics) && !reconciliationComplete,
    reason: reconciliationComplete || !analytics ? billingOpts.reason : 'Provider reconciliation is incomplete (' + (analytics?.reconciliation?.status || 'not reported') + '); these are partial ledger totals, not a verified payment outcome' };
  add('analytics.external_paid_orders', 'External paid orders', analytics?.revenue?.external?.paidOrders ?? null, revenueOpts);
  add('analytics.external_booked_revenue_30d', 'External booked revenue, past 30 days, by currency', analytics?.revenue?.external?.bookedRevenueByCurrency ?? null, revenueOpts);

  // A permanent, stated gap is listed apart so the overall state reflects sources that failed, not a feature not built yet.
  const knownGaps = [];
  // Unit economics are estimates at list rates and start empty until the cost meter has samples, so they never decide the
  // summary's overall state; each one carries its own status.
  const states = Object.entries(fields).filter(([key]) => !knownGaps.includes(key) && !key.startsWith('economics.')).map(([, entry]) => entry.status);
  const bad = states.filter((state) => state === 'unavailable').length;
  const overall = !money && !analytics ? 'unavailable' : states.every((state) => state === 'ok' || state === 'verified_zero') ? 'ok' : 'partial';
  return envelope('owner_console_summary', { generatedAt: refreshed, readOnly: true, windows: { checkouts: '7d and 30d', traffic: '30d', revenue: '30d' }, freshness: { displayRefreshedAt: refreshed, stripeCollectedAt: fresh.checkouts?.collectedAt || null, telemetryCollectedAt: fresh.traffic?.collectedAt || null, leadsCollectedAt: fresh.leads?.collectedAt || null, telemetryCacheSeconds: Math.round((deps.telemetryCacheMs ?? TELEMETRY_CACHE_MS) / 1000), billingSummaryCacheSeconds: Math.round(SUMMARY_TTL_MS / 1000) }, fields, knownGaps, unavailableFields: bad }, [], overall);
}

// GET /v1/admin/alerts: what needs the owner now, from the Money board and the Health report.
async function collectAlerts(deps, signal) {
  const [moneyRun, healthRun] = await Promise.all([
    attempt(() => collectMoney(deps, signal), () => 'money unavailable'),
    attempt(() => collectObservability(deps, signal), () => 'health unavailable'),
  ]);
  const money = moneyRun.ok ? moneyRun.value.data : null;
  const report = healthRun.ok ? healthRun.value.data?.report || null : null;
  const alerts = ownerAlerts.evaluateAlerts({ money, report });
  if (!money) alerts.push({ id: 'money_unchecked', level: 'amber', text: 'The money checks could not run this time.', action: 'Refresh in a minute.', tab: 'money' });
  if (!report) alerts.push({ id: 'health_unchecked', level: 'amber', text: 'The health checks could not run this time.', action: 'Refresh in a minute.', tab: 'observability' });
  const delivery = alertChannels().length ? alertChannels().join('_and_') + '_on_new_alert' : 'off';
  return envelope('owner_alerts', { alerts, checked: { money: Boolean(money), health: Boolean(report) }, delivery }, [], money && report ? 'ok' : 'partial');
}

// Where new alerts go: the owner's own incoming webhook (Slack, Discord or Teams) and/or an email to the owner addresses
// through the app's existing mail provider. Both are off unless their variable is set.
function alertChannels() {
  const out = [];
  if (/^https:\/\//.test(String(process.env.THUMBGATE_OWNER_ALERT_WEBHOOK || '').trim())) out.push('webhook');
  if (String(process.env.THUMBGATE_OWNER_ALERT_EMAIL || '').trim().toLowerCase() === 'on') out.push('email');
  return out;
}

// One-shot webhook post for owner alerts. Kept local because scripts/webhook-delivery.js is a dev-only file the npm package must not ship.
function postOwnerWebhook(platform, webhookUrl, title, message) {
  const payload = platform === 'teams' ? { '@type': 'MessageCard', '@context': 'http://schema.org/extensions', summary: title, themeColor: '0076D7', title, text: message }
    : platform === 'discord' ? { embeds: [{ title, description: String(message).substring(0, 4096), color: 0x0076D7 }] }
      : { text: `*${title}*\n${message}` };
  const target = new URL(webhookUrl);
  const body = JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const req = (target.protocol === 'https:' ? require('https') : require('http')).request(target, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }, timeout: 10000 }, (res) => {
      res.resume();
      res.on('end', () => (res.statusCode >= 200 && res.statusCode < 300 ? resolve(res.statusCode) : reject(new Error(`Webhook HTTP ${res.statusCode}`))));
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('Webhook timeout')));
    req.end(body);
  });
}

const TRANSIENT_ALERTS = new Set(['stripe_unreadable', 'telemetry_unreadable', 'money_unchecked', 'health_unchecked']);
// An unreadable-source alert is sent only when it is still failing on this many checks in a row (checks are 15 minutes apart).
const TRANSIENT_CHECKS_TO_SEND = 3;
const failingFor = (sinceIso, nowMs) => {
  const minutes = Math.max(1, Math.round((nowMs - Date.parse(sinceIso)) / 60000));
  return minutes < 90 ? minutes + ' minutes' : Math.round(minutes / 60) + ' hours';
};

// Pure step of the delivery check: which alerts fire, which are still being counted, and the new streaks.
function nextAlertDeliveryState(deliverable, state, nowMs = Date.now()) {
  const before = new Set(Array.isArray(state?.firing) ? state.firing : []);
  const streaks = {};
  const firing = [];
  const pending = [];
  const added = [];
  for (const alert of deliverable) {
    if (!TRANSIENT_ALERTS.has(alert.id)) { firing.push(alert); if (!before.has(alert.id)) added.push(alert); continue; }
    const prev = state?.streaks?.[alert.id]
      || (Array.isArray(state?.pending) && state.pending.includes(alert.id) ? { count: 1, since: state.checkedAt || new Date(nowMs).toISOString() } : null);
    if (before.has(alert.id)) { firing.push(alert); continue; }
    const count = (prev?.count || 0) + 1;
    const since = prev?.since || new Date(nowMs).toISOString();
    if (count >= TRANSIENT_CHECKS_TO_SEND) {
      firing.push(alert);
      added.push({ ...alert, text: alert.text + ' It has been failing for ' + failingFor(since, nowMs) + '.' });
    } else { pending.push(alert.id); streaks[alert.id] = { count, since }; }
  }
  return { firing: firing.map((alert) => alert.id), pending, streaks, added };
}

// Checks the alerts every 15 minutes and sends the new ones to the channels above. Does nothing when none is set.
function startAlertDelivery(makeDeps, { intervalMs = 15 * 60 * 1000, firstCheckMs = 60000, send } = {}) {
  const channels = alertChannels();
  if (!channels.length && !send) return null;
  const url = String(process.env.THUMBGATE_OWNER_ALERT_WEBHOOK || '').trim();
  const platform = /discord/i.test(url) ? 'discord' : /office|teams|logic\.azure/i.test(url) ? 'teams' : 'slack';
  const deliver = send || (async ({ title, message }) => {
    if (channels.includes('webhook')) await postOwnerWebhook(platform, url, title, message).catch(() => null);
    if (channels.includes('email')) {
      const to = require('./bot-detection').getOwnerEmails();
      const sent = to.length ? await require('./mailer/resend-mailer').sendEmail({ to: String(to[0]), subject: title, text: message }).catch(() => null) : null;
      console.log('[owner-alerts] email ' + (sent && sent.sent !== false ? 'sent' : 'not sent (' + (sent?.reason || (to.length ? 'error' : 'no_owner_address')) + ')'));
    }
  });
  console.log('[owner-alerts] delivery on: ' + (channels.join(', ') || 'custom'));
  // State lives on the volume (owner-alert-delivery.json), so a deploy or restart never re-sends an alert that is
  // still firing. The first check ever also sends one confirmation, so the channel is proven before a real alert needs it.
  const readState = (deps) => { const read = readObject(deps.feedbackDir, 'owner-alert-delivery.json'); return read.state === 'ok' ? read.value : null; };
  const writeState = (deps, state) => fs.writeFileSync(path.join(deps.feedbackDir, 'owner-alert-delivery.json'), JSON.stringify(state));
  const run = async () => {
    try {
      const deps = makeDeps();
      const result = await collectAlerts(deps, AbortSignal.timeout(30000));
      const state = readState(deps);
      // A read that fails (Stripe or telemetry unreadable, a check that timed out) is usually a slow answer or a cold
      // start after a deploy, so it is sent only when it is still failing on the third check in a row (checks are
      // 15 minutes apart), with how long it has been failing. One good check clears the count. Red alerts are not counted.
      const deliverable = result.data.alerts.filter(ownerAlerts.isDeliverable);
      const { firing, pending, streaks, added } = nextAlertDeliveryState(deliverable, state);
      writeState(deps, { confirmedAt: state?.confirmedAt || new Date().toISOString(), channels, firing, pending, streaks, checkedAt: new Date().toISOString() });
      if (!state?.confirmedAt) await deliver({ title: 'ThumbGate: alert delivery is on', message: 'This is the one-time test that owner alerts reach you. New alerts from thumbgate.ai/admin will arrive here, each once, checked every 15 minutes. Firing right now: ' + firing.length + '.\nhttps://thumbgate.ai/admin' });
      console.log('[owner-alerts] checked: ' + firing.length + ' firing, ' + added.length + ' new');
      if (!added.length) return;
      await deliver(ownerAlerts.formatAlertMessage(added));
    } catch { /* an alert check never takes the server down */ }
  };
  const timer = setInterval(run, intervalMs);
  timer.unref?.();
  setTimeout(run, firstCheckMs).unref?.();
  return timer;
}

async function collectAdminSection(route, deps, externalSignal) {
  if (activeCollections >= 2) throw failure('collection_busy');
  activeCollections += 1;
  const controller = new AbortController();
  const abort = () => controller.abort();
  externalSignal?.addEventListener('abort', abort, { once: true });
  if (externalSignal?.aborted) abort();
  const timer = setTimeout(abort, deps.sectionTimeoutMs || 10000);
  try {
    const operation = async () => {
      stopped(controller.signal);
      if (route.section === 'overview') return envelope('current_process', { health: deps.health(), sections: ['stripe', 'data', 'analytics', 'observability'] });
      if (route.section === 'money') return collectMoney(deps, controller.signal);
      if (route.section === 'summary') return collectSummary(deps, controller.signal);
      if (route.section === 'alerts') return collectAlerts(deps, controller.signal);
      if (route.section === 'economics') return collectEconomics(deps, controller.signal);
      if (route.section === 'sources') return collectSources(deps, controller.signal);
      if (route.section === 'leads') return collectLeads(deps, controller.signal);
      if (route.section === 'stripe') return collectStripe(route, deps, controller.signal);
      if (route.section === 'data') return collectData(route, deps, controller.signal);
      if (route.section === 'observability') return collectObservability(deps, controller.signal);
      if (route.section === 'behavior') return collectBehavior(deps, controller.signal);
      return collectAnalytics(deps, controller.signal);
    };
    return await deadline(operation(), deps.sectionTimeoutMs || 10000, controller.signal);
  } catch (error) {
    return envelope(route.section, null, [error.code === 'collection_timeout' ? 'collection_timeout' : 'source_unavailable'], 'unavailable');
  } finally {
    abort(); clearTimeout(timer); externalSignal?.removeEventListener('abort', abort); activeCollections -= 1;
  }
}

module.exports = { hashSessionToken, collectLeads, collectSources,paymentAccessCheck, checkoutLogRow, checkoutOutcome, PRIVATE_HEADERS, RESPONSE_LIMIT, monthlyRecurring, collectAlerts, startAlertDelivery, nextAlertDeliveryState, adminPath, parseAdminRoute, readOwnerIdentity, readSessionState, collectMoney, collectAnalytics, collectSummary, summaryParts, collectAdminSection, createRuntimeObservations, githubCommitTitle, collectObservability, projectAnalytics, projectStripe, readObject, countRecords, guardPath };
