'use strict';

// value-notice: the "what did ThumbGate do for me lately" line at session start.
// A person who installs, sees one block and then never hears from ThumbGate again has no reason to come back.
// This prints ONE short line, at most every 3 days, only when the audit trail holds real blocks from the last 7 days.
// Local only: it reads the audit trail on this machine, writes one small state file and sends nothing anywhere.
// Off with THUMBGATE_VALUE_NOTICE=0.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DAY = 24 * 60 * 60 * 1000;
const EVERY_MS = 3 * DAY;
const WINDOW_MS = 7 * DAY;

function stateFile(env = process.env) {
  return path.join(env.HOME || env.USERPROFILE || os.homedir(), '.thumbgate', 'value-notice.json');
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; }
}

function defaultReport(now) {
  return require('./block-report').buildBlockReport({ sinceMs: WINDOW_MS, now });
}

/** Returns the one-line notice, or null (off, nothing to report, or shown within the last 3 days). */
function valueNotice({ env = process.env, now = Date.now(), report = defaultReport } = {}) {
  if (env.THUMBGATE_VALUE_NOTICE === '0') return null;
  try {
    const file = stateFile(env);
    const state = readJson(file);
    if (state.shownAt && now - state.shownAt < EVERY_MS) return null;
    const totals = (report(now) || {}).totals || {};
    const held = Number(totals.held) || 0;
    if (held < 1) return null;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ ...state, shownAt: now, held }));
    const what = held === 1 ? 'one risky tool call' : `${held} risky tool calls`;
    return `ThumbGate held ${what} in the last 7 days. See them: thumbgate recap`;
  } catch {
    return null;
  }
}

module.exports = { valueNotice, stateFile, EVERY_MS };
