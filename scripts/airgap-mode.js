'use strict';

const TRUTHY = new Set(['1', 'true', 'yes', 'on']);

function isOfflineMode(env = process.env) {
  const raw = String(env?.THUMBGATE_OFFLINE || env?.THUMBGATE_AIRGAP || '').trim().toLowerCase();
  return TRUTHY.has(raw);
}

function isLoopbackHost(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return false;
  if (host === 'localhost' || host === '::1' || host === '0.0.0.0') return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (host.endsWith('.local') || host.endsWith('.internal')) return true;
  return false;
}

function isPrivateLanHost(hostname) {
  const host = String(hostname || '').trim();
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  const match172 = host.match(/^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/);
  if (match172) {
    const second = Number(match172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  return false;
}

function isOutboundAllowed(targetUrl, env = process.env) {
  if (!isOfflineMode(env)) return true;
  try {
    const parsed = new URL(String(targetUrl || ''));
    if (isLoopbackHost(parsed.hostname)) return true;
    const allowPrivateLan = TRUTHY.has(String(env?.THUMBGATE_OFFLINE_ALLOW_LAN || '').trim().toLowerCase());
    if (allowPrivateLan && isPrivateLanHost(parsed.hostname)) return true;
    return false;
  } catch {
    return false;
  }
}

function getAirgapConfig(env = process.env) {
  const offline = isOfflineMode(env);
  return {
    offline,
    telemetryDisabled: offline,
    sentryDisabled: offline,
    posthogDisabled: offline,
    updateChecksDisabled: offline,
    allowLocalLlm: true,
    allowPrivateLan: offline
      ? TRUTHY.has(String(env?.THUMBGATE_OFFLINE_ALLOW_LAN || '').trim().toLowerCase())
      : true,
    mode: offline ? 'airgap-on-prem' : 'standard',
  };
}

module.exports = {
  isOfflineMode,
  isLoopbackHost,
  isPrivateLanHost,
  isOutboundAllowed,
  getAirgapConfig,
};
