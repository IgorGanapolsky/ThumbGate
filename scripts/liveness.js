'use strict';

// Liveness: the optional "feels alive" touches (glove line, "saved you" counts, close calls).
// Igor, 2026-12-26: every effect is a setting, on by default, never enforced. Turning them off changes no gate decision.
// Settings live in the user settings file (<home>/.thumbgate/settings.json) under "liveness":
//   { "liveness": { "enabled": true, "effects": { "saves": true, "glove": true, ... } } }
// THUMBGATE_LIVENESS=0 turns everything off for one process (CI, agents).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const EFFECTS = Object.freeze({
  glove: 'Colored glove (green, yellow, red) on ThumbGate lines',
  saves: 'The "stopped N risky commands" count at session start and in `thumbgate saves`',
  closeCalls: 'The "almost" line for blocks that were let through',
});

const GLOVES = Object.freeze({ green: '🟢', yellow: '🟡', red: '🔴' });
const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const UNIT_LABELS = Object.freeze({
  m: ['minute', 'minutes'],
  h: ['hour', 'hours'],
  d: ['day', 'days'],
  w: ['week', 'weeks'],
});

function formatWindow(sinceText, sinceMs) {
  const m = /^(\d{1,4})\s*([mhdw])$/i.exec(String(sinceText || '').trim());
  if (m) {
    const count = Number(m[1]);
    if (count > 0) {
      const [singular, plural] = UNIT_LABELS[m[2].toLowerCase()];
      return `${count} ${count === 1 ? singular : plural}`;
    }
  }
  if (sinceMs % DAY_MS === 0) { const d = sinceMs / DAY_MS; return `${d} ${d === 1 ? 'day' : 'days'}`; }
  if (sinceMs % HOUR_MS === 0) { const h = sinceMs / HOUR_MS; return `${h} ${h === 1 ? 'hour' : 'hours'}`; }
  const mins = Math.max(1, Math.round(sinceMs / MINUTE_MS));
  return `${mins} ${mins === 1 ? 'minute' : 'minutes'}`;
}

function settingsFile(env = process.env) {
  const base = env.HOME || env.USERPROFILE || os.homedir();
  return path.join(base, '.thumbgate', 'settings.json');
}

function readSettings(env = process.env) {
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsFile(env), 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function envOff(env) {
  return ['0', 'off', 'false'].includes(String(env.THUMBGATE_LIVENESS || '').toLowerCase());
}

/** True when the effect should show. The master switch, the env override or the effect's own switch each silence it. */
function isOn(effect, { env = process.env } = {}) {
  if (envOff(env)) return false;
  const live = readSettings(env).liveness || {};
  if (live.enabled === false) return false;
  if (effect && live.effects && live.effects[effect] === false) return false;
  return true;
}

/** Turn the master switch (effect omitted or "all") or one effect on or off. Returns the stored liveness block. */
function setLiveness(effect, on, { env = process.env } = {}) {
  const key = effect && effect !== 'all' ? effect : null;
  if (key && !Object.prototype.hasOwnProperty.call(EFFECTS, key)) {
    throw new Error(`Unknown effect "${key}". Choose one of: all, ${Object.keys(EFFECTS).join(', ')}`);
  }
  const file = settingsFile(env);
  const settings = readSettings(env);
  const live = { enabled: true, ...(settings.liveness || {}) };
  live.effects = { ...(live.effects || {}) };
  if (key) live.effects[key] = Boolean(on);
  else live.enabled = Boolean(on);
  settings.liveness = live;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`);
  return live;
}

function status({ env = process.env } = {}) {
  return {
    enabled: isOn(null, { env }),
    envOverride: envOff(env),
    effects: Object.fromEntries(Object.keys(EFFECTS).map((name) => [name, isOn(name, { env })])),
  };
}

function glove(color, { env = process.env } = {}) {
  return isOn('glove', { env }) && GLOVES[color] ? `${GLOVES[color]} ` : '';
}

function formatStatus(s) {
  const lines = [`Liveness: ${s.enabled ? 'on' : 'off'}${s.envOverride ? ' (THUMBGATE_LIVENESS turns it off for this process)' : ''}`];
  for (const [name, desc] of Object.entries(EFFECTS)) lines.push(`  ${s.effects[name] ? 'on ' : 'off'} ${name.padEnd(10)} ${desc}`);
  lines.push('', 'Change it: thumbgate liveness off | on | <effect> off | <effect> on');
  return lines.join('\n');
}

// `thumbgate liveness [status | on | off | <effect> on | <effect> off]`. Returns the exit code.
function livenessCmd(argv = [], { env = process.env, out = (t) => console.log(t) } = {}) {
  const [a, b] = argv.filter((x) => !x.startsWith('--'));
  if (!a || a === 'status') { out(formatStatus(status({ env }))); return 0; }
  const flag = (v) => (v === 'on' ? true : v === 'off' ? false : null);
  try {
    if (flag(a) !== null && !b) setLiveness(null, flag(a), { env });
    else if (flag(b) !== null) setLiveness(a, flag(b), { env });
    else { out('Usage: thumbgate liveness [status | on | off | <effect> on | <effect> off]'); return 1; }
  } catch (err) { out(err.message); return 1; }
  out(formatStatus(status({ env })));
  return 0;
}

// `thumbgate saves [--since=7d]`: read-only. Runs whenever asked, even if the session-start line is switched off.
function savesCmd(argv = [], { env = process.env, out = (t) => console.log(t), report } = {}) {
  const { parseSince, buildBlockReport } = require('./block-report');
  const since = (argv.find((x) => x.startsWith('--since=')) || '').slice(8);
  const sinceMs = parseSince(since) || 7 * DAY_MS;
  const windowText = formatWindow(since, sinceMs);
  const rep = report || buildBlockReport({ sinceMs, env });
  const totals = (rep && rep.totals) || {};
  const held = Number(totals.held) || 0;
  const letThrough = (Number(totals.overridden) || 0) + (Number(totals.rerunAllowed) || 0);
  const totalBlocks = Number(totals.blocks) || (held + letThrough);
  const g = (color) => glove(color, { env });
  if (!held && !letThrough && !totalBlocks) {
    out(`${g('green')}No risky tool call needed stopping in the last ${windowText}.`);
    return 0;
  }
  if (held > 0) {
    out(`${g('red')}Stopped ${held === 1 ? 'one risky command' : `${held} risky commands`} in the last ${windowText}, and each block stood (not overridden, not re-run and allowed).`);
  } else {
    out(`${g('yellow')}Stopped ${totalBlocks === 1 ? 'one risky command' : `${totalBlocks} risky commands`} in the last ${windowText}, but no block held.`);
  }
  if (letThrough > 0 && isOn('closeCalls', { env })) {
    out(`${g('yellow')}Almost: ${letThrough} ${letThrough === 1 ? 'block was' : 'blocks were'} let through after an override or a re-run.`);
  }
  out('Details: thumbgate recap');
  return 0;
}

module.exports = { EFFECTS, GLOVES, isOn, setLiveness, status, glove, formatStatus, livenessCmd, savesCmd };
