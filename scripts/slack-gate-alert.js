'use strict';

/**
 * Optional Slack alert when a ThumbGate gate blocks an agent action or holds it for approval.
 *
 * Off unless THUMBGATE_SLACK_WEBHOOK_URL is set to a Slack incoming webhook (free on every Slack plan).
 * Only https://hooks.slack.com/ URLs are accepted, so a gate message can never be posted anywhere else.
 * The alert names the gate, the tool and the project, never the tool input; the gate's own text is
 * secret-redacted and clipped. The same gate in the same project alerts at most once per 10 minutes.
 * Delivery runs in a detached child so the hook never waits on Slack.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const THROTTLE_MS = 10 * 60 * 1000;
const TEXT_LIMIT = 300;
const ALERT_ACTIONS = new Set(['block', 'approve']);

function webhookUrl(env = process.env) {
  const raw = String(env.THUMBGATE_SLACK_WEBHOOK_URL || '').trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.hostname !== 'hooks.slack.com') return null;
    return url.toString();
  } catch (_) {
    return null;
  }
}

function shouldAlert(action, env = process.env) {
  if (ALERT_ACTIONS.has(action)) return true;
  return action === 'warn' && env.THUMBGATE_SLACK_ALERT_WARN === '1';
}

function redact(text) {
  try {
    return require('./secret-redaction').redactSecrets(text);
  } catch (_) {
    return text;
  }
}

function clip(text) {
  const value = String(text || '').replace(/\s+/g, ' ').trim();
  return value.length <= TEXT_LIMIT ? value : `${value.slice(0, TEXT_LIMIT - 1)}…`;
}

function buildPayload({ gateId, action, toolName, projectKey, message }, env = process.env) {
  const verb = action === 'block' ? '🛑 blocked' : action === 'approve' ? '✋ is holding for approval' : '⚠️ flagged';
  const tool = toolName ? ` \`${clip(toolName)}\`` : ' an action';
  const project = projectKey && projectKey !== 'unassigned' ? ` in *${clip(projectKey)}*` : '';
  const lines = [`ThumbGate ${verb}${tool}${project} (gate \`${clip(gateId)}\`).`];
  const why = clip(redact(message));
  if (why) lines.push(`> ${why}`);
  // THUMBGATE_SLACK_FEEDBACK_BUTTONS=1 adds Slack's 👍/👎 buttons. Only turn it on when the Slack app that owns this
  // webhook has its Interactivity URL pointed at a deployed deploy/netlify/functions/slack-feedback.mjs; otherwise the buttons do nothing.
  if (env.THUMBGATE_SLACK_FEEDBACK_BUTTONS === '1') {
    const text = lines.join('\n');
    return {
      text,
      blocks: [
        { type: 'section', text: { type: 'mrkdwn', text } },
        require('./slack-feedback').buildFeedbackBlock(),
      ],
    };
  }
  lines.push('Give the agent 👍 or 👎 in your session so ThumbGate learns from it.');
  return { text: lines.join('\n') };
}

function statePath(env = process.env) {
  return env.THUMBGATE_SLACK_ALERT_STATE || path.join(os.homedir(), '.thumbgate', 'slack-alert-state.json');
}

function throttled(key, now, env = process.env) {
  const file = statePath(env);
  let state = {};
  try { state = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch (_) { state = {}; }
  if (Number.isFinite(state[key]) && now - state[key] < THROTTLE_MS) return true;
  for (const [k, at] of Object.entries(state)) if (!Number.isFinite(at) || now - at >= THROTTLE_MS) delete state[k];
  state[key] = now;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(state));
  } catch (_) { /* best effort */ }
  return false;
}

/**
 * Returns true when an alert was handed to a delivery child. Never throws.
 * `spawnFn` and `now` are for tests.
 */
function notifyGateEvent(event = {}, { env = process.env, spawnFn, now = Date.now() } = {}) {
  try {
    const url = webhookUrl(env);
    if (!url || !event.gateId || !shouldAlert(event.action, env)) return false;
    if (!spawnFn && env.NODE_TEST_CONTEXT) return false;
    if (throttled(`${event.projectKey || 'unassigned'}:${event.gateId}:${event.action}`, now, env)) return false;
    const payload = JSON.stringify(buildPayload(event, env));
    const child = (spawnFn || require('child_process').spawn)(process.execPath, [__filename, '--deliver'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...env, THUMBGATE_SLACK_ALERT_PAYLOAD: payload },
    });
    if (child && typeof child.on === 'function') child.on('error', () => {});
    if (child && typeof child.unref === 'function') child.unref();
    return true;
  } catch (_) {
    return false;
  }
}

function postPayload(url, payload) {
  return new Promise((resolve) => {
    try {
      const req = require('https').request(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
        timeout: 8000,
      }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode >= 200 && res.statusCode < 300));
      });
      req.on('error', () => resolve(false));
      req.on('timeout', () => { req.destroy(); resolve(false); });
      req.end(payload);
    } catch (_) {
      resolve(false);
    }
  });
}

module.exports = { notifyGateEvent, buildPayload, webhookUrl, shouldAlert, THROTTLE_MS };

if (require.main === module && process.argv[2] === '--deliver') {
  const url = webhookUrl();
  const payload = process.env.THUMBGATE_SLACK_ALERT_PAYLOAD || '';
  if (url && payload) postPayload(url, payload).catch(() => {});
}
