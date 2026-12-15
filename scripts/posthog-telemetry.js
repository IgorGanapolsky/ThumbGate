'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const pkg = require('../package.json');

// Hosted-only PostHog delivery. Shared CLI persistence never imports or invokes this adapter.
// Wire contract: https://posthog.com/docs/api/capture-v1 (checked 2026-12-15).
const POSTHOG_CLI_EVENTS = new Set(['cli_init', 'first_block', 'first_block_upsell_shown', 'first_block_upsell_skipped']);
const POSTHOG_WEB_EVENTS = new Set(['checkout_interstitial_shown', 'checkout_interstitial_cta_clicked', 'stripe_redirect_started', 'pro_checkout_direct_stripe']);
const POSTHOG_UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const POSTHOG_VERSION = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;
const POSTHOG_AGENTS = new Set(['claude-code', 'cursor', 'codex', 'other']);
const POSTHOG_PLATFORMS = new Set(['linux', 'darwin', 'win32', 'freebsd', 'openbsd', 'aix', 'sunos']);
const POSTHOG_RETRY_STATUS = new Set([404, 408, 429, 500, 502, 503, 504]);
const POSTHOG_PROPERTY_KEYS = new Set(['$geoip_disable', 'is_test', 'capture_origin', 'identity_scope', 'event_time_basis', 'agent', 'platform', 'version', 'plan', 'checkout_route', 'minutes_since_install', 'build_sha']);
const POSTHOG_RECEIPT_REASON = /^(?:provider_ok|provider_warning|provider_drop|provider_retry|unknown_result|quota|network_error|missing_result|malformed_2xx|corrupt_record|target_changed|retry_expired|storage_error|queue_full|state_corrupt|http_(?:\d{3}|invalid))$/;

function posthogUuid(now = Date.now()) {
  const bytes = crypto.randomBytes(16);
  bytes.writeUIntBE(now, 0, 6);
  bytes[6] = (bytes[6] & 15) | 112;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function buildPosthogEvent(entry, { origin, payload = {} } = {}) {
  if (!entry || !['client_reported', 'server_recorded'].includes(origin)) return null;
  const affirmative = (v) => v === true || v === 1 || /^(?:true|1)$/i.test(String(v));
  const excluded = (value) => value && ['demo', 'isTest', 'is_test', 'isInternal', 'is_internal', 'isBot', 'isBotTraffic'].some((key) => affirmative(value[key]));
  if (excluded(entry) || excluded(payload) || excluded(payload.props)) return null;
  if (entry.audience !== 'external' || entry.isExternal !== true || /^(owner|ci|bot|test|internal)$/i.test(entry.visitorType || '')) return null;
  const name = entry.eventType || entry.event;
  const cli = POSTHOG_CLI_EVENTS.has(name);
  const id = String(cli ? entry.installId || '' : entry.visitorId || '').toLowerCase();
  const installId = (v) => POSTHOG_UUID.test(v) || /^[a-f0-9]{32}$/.test(v);
  if (cli) {
    if (entry.clientType !== 'cli' || entry.visitorType !== 'real_user' || !installId(id)) return null;
    // The separate project-config init ping has no session ID; it is not another installation.
    if (name !== 'first_block' && (!installId(String(entry.sessionId || '')) || origin !== 'client_reported')) return null;
  } else {
    if (!POSTHOG_WEB_EVENTS.has(name) || entry.clientType !== 'web') return null;
    if (!POSTHOG_UUID.test(id) && !/^visitor_[a-z0-9]{6,14}_[a-f0-9]{12}$/.test(id)) return null;
    const serverEvent = ['stripe_redirect_started', 'pro_checkout_direct_stripe'].includes(name);
    if (origin !== (serverEvent ? 'server_recorded' : 'client_reported')) return null;
    const pages = name === 'pro_checkout_direct_stripe' ? ['/go/pro-direct', '/go/pro-annual', '/go/founding-100'] : ['/checkout/pro'];
    if (!pages.includes(entry.page)) return null;
  }
  if (!Number.isFinite(Date.parse(entry.receivedAt))) return null;
  const properties = {
    $geoip_disable: true, is_test: false, capture_origin: origin,
    identity_scope: cli ? 'install' : 'browser', event_time_basis: 'server_received',
  };
  if (POSTHOG_AGENTS.has(entry.agent)) properties.agent = entry.agent;
  if (POSTHOG_PLATFORMS.has(entry.platform)) properties.platform = entry.platform;
  if (POSTHOG_VERSION.test(entry.version || '')) properties.version = entry.version;
  if (['pro', 'team'].includes(entry.planId)) properties.plan = entry.planId;
  if (!cli) properties.checkout_route = entry.page;
  if (cli && Number.isFinite(entry.minutesSinceInstall) && entry.minutesSinceInstall >= 0 && entry.minutesSinceInstall <= 5256000) properties.minutes_since_install = entry.minutesSinceInstall;
  return {
    event: name,
    distinct_id: `thumbgate:${cli ? 'install' : 'visitor'}:${crypto.createHash('sha256').update(id).digest('hex')}`,
    timestamp: new Date(entry.receivedAt).toISOString(), options: { process_person_profile: false }, properties,
  };
}

function validPosthogQueue(row, id) {
  const e = row?.event;
  const p = e?.properties;
  if (!e || !p || e.uuid !== id || !POSTHOG_UUID.test(id) || !POSTHOG_UUID.test(row.requestId || '')) return false;
  if (!Number.isInteger(row.attempt) || row.attempt < 0 || !Number.isFinite(row.nextAttemptAt) || !Number.isFinite(Date.parse(row.createdAt))) return false;
  if (e.options?.process_person_profile !== false || Object.keys(e.options).length !== 1 || !Number.isFinite(Date.parse(e.timestamp))) return false;
  if (Object.keys(e).some((key) => !['event', 'uuid', 'distinct_id', 'timestamp', 'options', 'properties'].includes(key))) return false;
  if (Object.keys(p).some((key) => !POSTHOG_PROPERTY_KEYS.has(key)) || p.$geoip_disable !== true) return false;
  const diagnostic = e.event === 'thumbgate_posthog_started';
  if (diagnostic) {
    if (!/^thumbgate:diagnostic:[a-f0-9-]{36}$/.test(e.distinct_id) || p.is_test !== true || p.capture_origin !== 'server_diagnostic' || p.identity_scope !== 'diagnostic' || p.event_time_basis !== 'server_started') return false;
  } else {
    const cli = POSTHOG_CLI_EVENTS.has(e.event);
    if (!cli && !POSTHOG_WEB_EVENTS.has(e.event)) return false;
    if (!new RegExp(`^thumbgate:${cli ? 'install' : 'visitor'}:[a-f0-9]{64}$`).test(e.distinct_id) || p.is_test !== false || p.identity_scope !== (cli ? 'install' : 'browser') || p.event_time_basis !== 'server_received') return false;
    if (!['client_reported', 'server_recorded'].includes(p.capture_origin)) return false;
    if (cli && e.event !== 'first_block' && p.capture_origin !== 'client_reported') return false;
    if (!cli) {
      const serverEvent = ['stripe_redirect_started', 'pro_checkout_direct_stripe'].includes(e.event);
      const pages = e.event === 'pro_checkout_direct_stripe' ? ['/go/pro-direct', '/go/pro-annual', '/go/founding-100'] : ['/checkout/pro'];
      if (p.capture_origin !== (serverEvent ? 'server_recorded' : 'client_reported') || !pages.includes(p.checkout_route)) return false;
    }
  }
  if (p.version !== undefined && !POSTHOG_VERSION.test(p.version)) return false;
  if (p.agent !== undefined && !POSTHOG_AGENTS.has(p.agent)) return false;
  if (p.platform !== undefined && !POSTHOG_PLATFORMS.has(p.platform)) return false;
  if (p.plan !== undefined && !['pro', 'team'].includes(p.plan)) return false;
  if (p.checkout_route !== undefined && !['/checkout/pro', '/go/pro-direct', '/go/pro-annual', '/go/founding-100'].includes(p.checkout_route)) return false;
  if (p.minutes_since_install !== undefined && (!Number.isFinite(p.minutes_since_install) || p.minutes_since_install < 0 || p.minutes_since_install > 5256000)) return false;
  return p.build_sha === undefined || /^[a-f0-9]{40}$/.test(p.build_sha);
}

function createPosthogTelemetry({ feedbackDir, env = process.env, fetchImpl = globalThis.fetch, now = Date.now, random = Math.random, version = pkg.version, buildSha = '', maxQueue = 1000, timeoutMs = 3000 } = {}) {
  const key = String(env.POSTHOG_API_KEY || '').trim();
  const host = String(env.POSTHOG_HOST || '').replace(/\/$/, '');
  const outbox = env.THUMBGATE_POSTHOG_OUTBOX_DIR || (feedbackDir ? path.join(feedbackDir, 'posthog-outbox') : '');
  let configuration = env.THUMBGATE_POSTHOG_ENABLED === '1' && !env.NODE_TEST_CONTEXT && env.NODE_ENV !== 'test' ? 'ready' : 'disabled';
  if (configuration === 'ready' && !/^phc_[a-zA-Z0-9_-]{16,}$/.test(key)) configuration = 'invalid_project_token';
  if (configuration === 'ready' && !['https://us.i.posthog.com', 'https://eu.i.posthog.com'].includes(host)) configuration = 'invalid_host';
  if (configuration === 'ready' && (!path.isAbsolute(outbox) || typeof fetchImpl !== 'function')) configuration = 'invalid_runtime';
  const target = crypto.createHash('sha256').update(`${host}\0${key}`).digest('hex');
  const client = `thumbgate/${POSTHOG_VERSION.test(version) ? version : '0.0.0'}`;
  const maxAgeMs = 7 * 86400000;
  let inFlight = null;
  let timer = null;
  let started = false;
  let lastError = null;
  let pausedReason = null;
  const pendingName = /^[a-f0-9-]{36}\.json(?:\.sending)?$/;
  const receiptName = /^[a-f0-9-]{36}\.receipt$/;
  const names = () => { try { return fs.readdirSync(outbox).sort(); } catch (e) { if (e.code === 'ENOENT') return []; throw e; } };
  const read = (file) => { if (fs.statSync(file).size > 8192) throw new Error('oversized'); return JSON.parse(fs.readFileSync(file, 'utf8')); };
  const write = (file, value) => {
    const temp = `${file}.${crypto.randomUUID()}.tmp`;
    try { fs.writeFileSync(temp, JSON.stringify(value), { flag: 'wx', mode: 0o600 }); fs.renameSync(temp, file); }
    finally { try { fs.unlinkSync(temp); } catch { /* rename already removed it */ } }
  };
  const loadState = () => {
    pausedReason = null;
    try {
      const state = read(path.join(outbox, 'state.json'));
      if (!state || !/^[a-f0-9]{64}$/.test(state.target) || (state.lastError !== null && !POSTHOG_RECEIPT_REASON.test(state.lastError))) throw new Error('invalid state');
      if (state.target === target) lastError = state.lastError;
    } catch (e) { if (e.code !== 'ENOENT') { pausedReason = 'state_corrupt'; lastError = 'state_corrupt'; } }
    try {
      const pause = read(path.join(outbox, 'pause.json'));
      if (!pause || !/^[a-f0-9]{64}$/.test(pause.target) || !['quota', 'credentials'].includes(pause.reason)) throw new Error('invalid pause');
      if (pause.target === target) pausedReason = pause.reason;
    } catch (e) { if (e.code !== 'ENOENT') { pausedReason = 'state_corrupt'; lastError = 'state_corrupt'; } }
  };
  // Ordinary errors must never overwrite a quota/credential pause written by another replica.
  const saveState = () => write(path.join(outbox, 'state.json'), { target, lastError });
  const pause = (reason) => { pausedReason = reason; write(path.join(outbox, 'pause.json'), { target, reason }); };
  const fail = (reason) => { lastError = reason; try { saveState(); } catch { /* status also keeps the in-memory error */ } return { queued: false, reason }; };
  function enqueue(event) {
    if (configuration !== 'ready') return { queued: false, reason: configuration };
    try {
      fs.mkdirSync(outbox, { recursive: true, mode: 0o700 });
      if (names().filter((name) => pendingName.test(name) || name.endsWith('.tmp')).length >= maxQueue) return fail('queue_full');
      const stamp = now();
      event.uuid = posthogUuid(stamp);
      write(path.join(outbox, `${event.uuid}.json`), { target, requestId: crypto.randomUUID(), createdAt: new Date(stamp).toISOString(), attempt: 0, nextAttemptAt: stamp, event });
      return { queued: true, uuid: event.uuid };
    } catch { return fail('storage_error'); }
  }
  function finish(file, row, outcome) {
    const uuid = path.basename(file).slice(0, 36);
    const receipt = { target: /^[a-f0-9]{64}$/.test(outcome.target || '') ? outcome.target : target, uuid, event: row?.event?.event && [...POSTHOG_CLI_EVENTS, ...POSTHOG_WEB_EVENTS, 'thumbgate_posthog_started'].includes(row.event.event) ? row.event.event : 'unknown', at: Number.isFinite(Date.parse(outcome.at)) ? new Date(outcome.at).toISOString() : new Date(now()).toISOString(), attempt: Number.isInteger(row?.attempt) ? row.attempt : 0, result: outcome.result, reason: outcome.reason };
    // Save a terminal marker before cleanup; a crash after acceptance must not resend this row.
    write(file, { ...row, terminal: receipt });
    write(path.join(outbox, `${uuid}.receipt`), receipt);
    fs.unlinkSync(file);
    if (receipt.target === target) { lastError = outcome.result === 'accepted' ? null : outcome.reason; saveState(); }
    const receipts = names().filter((name) => receiptName.test(name)).map((name) => {
      try { return { name, at: Date.parse(read(path.join(outbox, name)).at) || 0 }; } catch { return { name, at: 0 }; }
    }).sort((a, b) => a.at - b.at);
    for (const old of receipts.slice(0, Math.max(0, receipts.length - 1000))) fs.unlinkSync(path.join(outbox, old.name));
  }
  async function send(row) {
    loadState();
    if (pausedReason) return { result: 'paused' };
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), timeoutMs);
    try {
      let res;
      try {
        res = await fetchImpl(`${host}/i/v1/analytics/events`, {
          method: 'POST', redirect: 'error', signal: controller.signal,
          headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'User-Agent': client,
            'PostHog-Sdk-Info': client, 'PostHog-Request-Id': row.requestId, 'PostHog-Attempt': String(row.attempt), 'PostHog-Request-Timestamp': new Date(now()).toISOString() },
          body: JSON.stringify({ created_at: row.createdAt, batch: [row.event] }),
        });
      } catch { return { result: 'retry', reason: 'network_error' }; }
      if (POSTHOG_RETRY_STATUS.has(res.status)) {
        const header = res.headers?.get?.('retry-after');
        const delay = header && Number.isFinite(Number(header)) ? Number(header) * 1000 : Date.parse(header || '') - now();
        try { await res.body?.cancel(); } catch { /* no response body needed */ }
        return { result: 'retry', reason: `http_${res.status}`, retryAfterMs: Math.max(0, Number.isFinite(delay) ? delay : 0) };
      }
      if (res.status === 402 || res.status === 401) pause(res.status === 402 ? 'quota' : 'credentials');
      if (!Number.isInteger(res.status) || res.status < 200 || res.status >= 300) { try { await res.body?.cancel(); } catch {} return { result: 'failed', reason: `http_${Number.isInteger(res.status) ? res.status : 'invalid'}` }; }
      let value;
      try { value = (await res.json())?.results?.[row.event.uuid]; } catch { return { result: 'failed', reason: 'malformed_2xx' }; }
      if (!value || typeof value.result !== 'string') return { result: 'failed', reason: 'missing_result' };
      if (value.result === 'retry') return { result: 'retry', reason: 'provider_retry' };
      if (value.result === 'drop') {
        if (value.details === 'events_over_quota') pause('quota');
        return { result: 'dropped', reason: value.details === 'events_over_quota' ? 'quota' : 'provider_drop' };
      }
      if (value.result === 'warning') return { result: 'warning', reason: 'provider_warning' };
      return { result: 'accepted', reason: value.result === 'ok' ? 'provider_ok' : 'unknown_result' };
    } finally { clearTimeout(deadline); }
  }
  async function drain() {
    if (configuration !== 'ready') return;
    loadState();
    let processed = 0;
    for (const name of names()) {
      if (name.endsWith('.tmp') && now() - fs.statSync(path.join(outbox, name)).mtimeMs > 60000) { fs.unlinkSync(path.join(outbox, name)); continue; }
      if (!pendingName.test(name) || processed >= 10) continue;
      let file = path.join(outbox, name);
      if (name.endsWith('.sending')) {
        if (now() - fs.statSync(file).mtimeMs < 60000) continue;
        const restored = file.slice(0, -8);
        if (fs.existsSync(restored)) continue;
        try { fs.renameSync(file, restored); } catch { continue; }
        file = restored;
      }
      const claimed = `${file}.sending`;
      try { fs.renameSync(file, claimed); fs.utimesSync(claimed, now() / 1000, now() / 1000); } catch { continue; }
      let row;
      try { row = read(claimed); if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('invalid record'); }
      catch { finish(claimed, null, { result: 'failed', reason: 'corrupt_record' }); processed++; continue; }
      if (row.terminal) {
        const terminal = row.terminal;
        const valid = ['accepted', 'warning', 'dropped', 'failed'].includes(terminal.result) && POSTHOG_RECEIPT_REASON.test(terminal.reason);
        finish(claimed, row, valid ? terminal : { result: 'failed', reason: 'corrupt_record' }); processed++; continue;
      }
      const uuid = path.basename(file).slice(0, 36);
      if (!validPosthogQueue(row, uuid) || row.target !== target) { finish(claimed, row, { result: 'failed', reason: row.target !== target ? 'target_changed' : 'corrupt_record' }); processed++; continue; }
      if (now() - Date.parse(row.createdAt) > maxAgeMs || row.attempt >= 10) { finish(claimed, row, { result: 'failed', reason: 'retry_expired' }); processed++; continue; }
      if (pausedReason) { fs.renameSync(claimed, file); processed++; continue; }
      if (row.nextAttemptAt > now()) { fs.renameSync(claimed, file); continue; }
      row.attempt++;
      const backoff = Math.min(3600000, 30000 * 2 ** (row.attempt - 1)) + Math.floor(random() * 1000);
      row.nextAttemptAt = now() + backoff;
      write(claimed, row);
      const outcome = await send(row);
      processed++;
      if (outcome.result === 'paused') { row.attempt--; write(claimed, row); fs.renameSync(claimed, file); break; }
      else if (outcome.result === 'retry') {
        row.nextAttemptAt = now() + Math.max(backoff, outcome.retryAfterMs || 0);
        lastError = outcome.reason; saveState(); write(claimed, row); fs.renameSync(claimed, file);
      } else { finish(claimed, row, outcome); }
    }
  }
  function flush() {
    if (inFlight) return inFlight;
    inFlight = drain().catch(() => { fail('storage_error'); }).finally(() => { inFlight = null; });
    return inFlight;
  }
  function status() {
    const result = { configuration, pausedReason, pending: 0, receipts: { accepted: 0, warning: 0, dropped: 0, failed: 0 }, receiptWindow: 'latest_1000', lastReceipt: null, lastError, queryReadbackVerified: false };
    if (configuration !== 'ready') return result;
    try {
      loadState(); result.pausedReason = pausedReason; result.lastError = lastError;
      for (const name of names()) {
        if (pendingName.test(name)) result.pending++;
        if (receiptName.test(name)) {
          const receipt = read(path.join(outbox, name));
          if (receipt?.target === target && Object.hasOwn(result.receipts, receipt.result) && POSTHOG_RECEIPT_REASON.test(receipt.reason)) {
            result.receipts[receipt.result]++;
            const at = Number.isFinite(Date.parse(receipt.at)) ? new Date(receipt.at).toISOString() : null;
            if (!result.lastReceipt || Date.parse(at) >= Date.parse(result.lastReceipt.at)) result.lastReceipt = { uuid: name.slice(0, 36), event: [...POSTHOG_CLI_EVENTS, ...POSTHOG_WEB_EVENTS, 'thumbgate_posthog_started'].includes(receipt.event) ? receipt.event : 'unknown', result: receipt.result, reason: receipt.reason, at, attempt: Number.isInteger(receipt.attempt) ? receipt.attempt : 0 };
          }
        }
      }
    } catch { result.lastError = 'storage_error'; }
    return result;
  }
  return {
    record(entry, context) { if (configuration !== 'ready') return { queued: false, reason: configuration }; const event = buildPosthogEvent(entry, context); return event ? enqueue(event) : { queued: false, reason: 'filtered' }; },
    flush, status,
    start() {
      if (started || configuration !== 'ready') return Promise.resolve();
      started = true;
      const properties = { $geoip_disable: true, is_test: true, capture_origin: 'server_diagnostic', identity_scope: 'diagnostic', event_time_basis: 'server_started', version: client.split('/')[1] };
      if (/^[a-f0-9]{40}$/.test(buildSha)) properties.build_sha = buildSha;
      enqueue({ event: 'thumbgate_posthog_started', distinct_id: `thumbgate:diagnostic:${crypto.randomUUID()}`, timestamp: new Date(now()).toISOString(), options: { process_person_profile: false }, properties });
      timer = setInterval(() => { void flush(); }, 30000); timer.unref();
      return flush();
    },
    stop() { if (timer) clearInterval(timer); timer = null; },
  };
}

module.exports = { createPosthogTelemetry, buildPosthogEvent };
