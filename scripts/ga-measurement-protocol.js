'use strict';

// Server-side GA4 purchase (Measurement Protocol) for a Stripe-verified /success page, so ad blockers and
// closed tabs cannot lose the sale. It does nothing unless THUMBGATE_GA_API_SECRET is set (create one in GA4:
// Admin > Data streams > the web stream > Measurement Protocol API secrets).
//
// Privacy: no hit for a Global Privacy Control / Do Not Track visitor, and none unless the visitor has a GA cookie
// (_ga exists only after they accepted analytics on the banner). Parameters never carry an email address.
// GA drops a repeat purchase with the same transaction_id, and a small in-memory set stops repeats from page reloads.

const https = require('https');
const { classifyAiSource } = require('./ai-referrer');

const ENDPOINT_HOST = 'www.google-analytics.com';
const sent = new Set();

function clientIdFromCookie(cookieHeader) {
  const match = /(?:^|;\s*)_ga=GA\d+\.\d+\.(\d+\.\d+)/.exec(String(cookieHeader || ''));
  return match ? match[1] : null;
}

function privacySignal(headers = {}) {
  return String(headers['sec-gpc'] || '').trim() === '1' || String(headers.dnt || '').trim() === '1';
}

function buildPurchasePayload({ clientId, transactionId, event, searchParams }) {
  const utmSource = searchParams && searchParams.get && searchParams.get('utm_source');
  const referrerHost = searchParams && searchParams.get && searchParams.get('referrer_host');
  const aiSource = classifyAiSource({ utmSource, referrerHost }) || 'none';
  return {
    client_id: clientId,
    events: [{
      name: 'purchase',
      params: { ...event.params, transaction_id: transactionId, ai_source: aiSource, engagement_time_msec: 1 },
    }],
  };
}

// Fire-and-forget. Resolves with { sent: boolean, reason? } and never throws.
function sendServerPurchase({ headers = {}, searchParams, event, transactionId, env = process.env, transport = https.request, measurementId }) {
  const secret = String(env.THUMBGATE_GA_API_SECRET || '').trim();
  if (!secret || !measurementId || !event || !transactionId) return Promise.resolve({ sent: false, reason: 'not_configured' });
  if (privacySignal(headers)) return Promise.resolve({ sent: false, reason: 'privacy_signal' });
  const clientId = clientIdFromCookie(headers.cookie);
  if (!clientId) return Promise.resolve({ sent: false, reason: 'no_analytics_consent' });
  if (sent.has(transactionId)) return Promise.resolve({ sent: false, reason: 'duplicate' });
  sent.add(transactionId);
  if (sent.size > 5000) sent.delete(sent.values().next().value);
  const body = JSON.stringify(buildPurchasePayload({ clientId, transactionId, event, searchParams }));
  const path = `/mp/collect?measurement_id=${encodeURIComponent(measurementId)}&api_secret=${encodeURIComponent(secret)}`;
  return new Promise((resolve) => {
    try {
      const req = transport({ host: ENDPOINT_HOST, path, method: 'POST', timeout: 3000, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (res) => {
        res.resume();
        res.on('end', () => resolve({ sent: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode }));
      });
      req.on('timeout', () => { req.destroy(); resolve({ sent: false, reason: 'timeout' }); });
      req.on('error', () => resolve({ sent: false, reason: 'request_error' }));
      req.end(body);
    } catch {
      resolve({ sent: false, reason: 'request_error' });
    }
  });
}

module.exports = { sendServerPurchase, buildPurchasePayload, clientIdFromCookie, privacySignal };
