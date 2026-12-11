'use strict';

// Walk-forward backtest for passive-learn foresight. Design: docs/designs/2026-12-10-passive-learning-foresight.md section 7.
// It measures anticipation ("flagged before it recurred"), not prevention. Deterministic: a fixed-seed generator drives the bootstrap.

const path = require('node:path');
const fs = require('node:fs');
const { buildForesight, canonicalizer, kindOf, readJsonl, visibleEntries, CONSTANTS } = require('./passive-learn');

const MIN_SESSIONS_FOR_COMPARISON = 20;
const MIN_REPEATS_FOR_COMPARISON = 30;
const GRID = { halfLifeDays: [7, 14, 28], minSessions: [2, 3] };
const BOOTSTRAP_RESAMPLES = 2000;
const NEXT_SESSIONS = 3;

function lcg(seed = 12345) { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; }

// sessions: [{ id, at, fingerprints: [..] }] in time order. rows are derived per session.
// A session's outcomes exist only once it ends (end = its last signal), so overlapping sessions cannot see each other's future.
function priorTo(sessions, i) { return sessions.slice(0, i).filter((s) => (s.end == null ? s.at : s.end) <= sessions[i].at); }
function rowsOf(sessions, i) {
  const rows = [];
  for (const s of priorTo(sessions, i)) for (const fp of s.fingerprints) rows.push({ kind: kindOf(fp), fingerprint: fp, sessionId: s.id, at: s.at });
  return rows;
}
// Returns ranked candidate entries ({fingerprint, lastSeen}); scoreArm applies the same retirement the session-start hook applies.
function briefingFor(arm, sessions, i, params) {
  const prior = priorTo(sessions, i);
  const now = sessions[i].at;
  const list = prior.map((s) => ({ sessionId: s.id, at: s.at }));
  let rows = rowsOf(sessions, i);
  if (arm === 'thumbs') rows = rows.filter((r) => r.kind === 'thumb');
  if (arm === 'no-tool-failure') rows = rows.filter((r) => r.kind !== 'tool-failure');
  if (arm === 'frequency') {
    const counts = new Map(); const last = new Map();
    const canon = canonicalizer(rows.map((r) => r.fingerprint));
    for (const r of rows) if (now - r.at <= CONSTANTS.WINDOW_DAYS * CONSTANTS.DAY_MS) {
      const k = canon(r.fingerprint);
      counts.set(k, (counts.get(k) || 0) + 1); last.set(k, Math.max(last.get(k) || 0, r.at));
    }
    return [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 10).map(([fingerprint]) => ({ fingerprint, lastSeen: last.get(fingerprint) }));
  }
  return buildForesight(rows, list, { now, halfLifeDays: params.halfLifeDays, minSessions: params.minSessions });
}

// universe: predicate on fingerprint deciding which repeats count for the arm.
function scoreArm(arm, sessions, params, { from = 1, universe = () => true } = {}) {
  const perFp = new Map(); // canonical fingerprint -> { repeats, flagged }
  let briefed = 0; let briefedRecurred = 0;
  const canon = canonicalizer(sessions.flatMap((s) => s.fingerprints));
  // Retirement replay: every session counts as a startup show; an entry retires after SHOWN_RETIRE shows and returns on recurrence.
  const shown = {};
  for (let i = 1; i < sessions.length; i += 1) {
    const inScore = i >= Math.max(1, from);
    const shownNow = visibleEntries(briefingFor(arm, sessions, i, params), shown).slice(0, CONSTANTS.TOP_N);
    for (const e of shownNow) {
      const prev = shown[e.fingerprint];
      const base = prev && !(e.lastSeen > Date.parse(prev.resetAt || 0)) ? prev.count || 0 : 0;
      shown[e.fingerprint] = { count: base + 1, resetAt: new Date(e.lastSeen).toISOString() };
    }
    if (!inScore) continue;
    const earlier = new Set();
    for (const sj of priorTo(sessions, i)) for (const fp of sj.fingerprints) earlier.add(canon(fp));
    const brief = new Set(shownNow.map((e) => canon(e.fingerprint)));
    const here = new Set(sessions[i].fingerprints.map(canon));
    for (const fp of here) {
      if (!earlier.has(fp) || !universe(fp)) continue;
      const cur = perFp.get(fp) || { repeats: 0, flagged: 0 };
      cur.repeats += 1;
      if (brief.has(fp)) cur.flagged += 1;
      perFp.set(fp, cur);
    }
    const next = new Set();
    for (let j = i; j < Math.min(sessions.length, i + NEXT_SESSIONS); j += 1) for (const fp of sessions[j].fingerprints) next.add(canon(fp));
    // Briefings with a shortened follow-up window (the last sessions) are right-censored and left out of precision.
    if (i + NEXT_SESSIONS <= sessions.length) for (const fp of brief) { briefed += 1; if (next.has(fp)) briefedRecurred += 1; }
  }
  let repeats = 0; let flagged = 0;
  for (const v of perFp.values()) { repeats += v.repeats; flagged += v.flagged; }
  return { repeats, flagged, rate: repeats ? flagged / repeats : null, briefed, precision: briefed ? briefedRecurred / briefed : null, perFp };
}

// Cluster bootstrap: resample fingerprints (repeats cluster by fingerprint), 95% percentile interval of the rate.
function bootstrapInterval(perFp, { resamples = BOOTSTRAP_RESAMPLES, seed = 12345 } = {}) {
  const cells = [...perFp.values()];
  if (cells.length < 2) return null;
  const rand = lcg(seed);
  const rates = [];
  for (let r = 0; r < resamples; r += 1) {
    let rep = 0; let fl = 0;
    for (let k = 0; k < cells.length; k += 1) { const c = cells[Math.floor(rand() * cells.length)]; rep += c.repeats; fl += c.flagged; }
    if (rep) rates.push(fl / rep);
  }
  rates.sort((a, b) => a - b);
  if (!rates.length) return null;
  return [rates[Math.floor(rates.length * 0.025)], rates[Math.min(rates.length - 1, Math.floor(rates.length * 0.975))]];
}

function chooseParams(sessions, half) {
  const first = sessions.slice(0, Math.max(2, half));
  let best = { halfLifeDays: CONSTANTS.HALF_LIFE_DAYS, minSessions: CONSTANTS.MIN_SESSIONS }; let bestRate = -1;
  for (const halfLifeDays of GRID.halfLifeDays) for (const minSessions of GRID.minSessions) {
    const sc = scoreArm('all', first, { halfLifeDays, minSessions });
    const rate = sc.rate == null ? -1 : sc.rate;
    if (rate > bestRate) { bestRate = rate; best = { halfLifeDays, minSessions }; }
  }
  return best;
}

function round(x) { return x == null ? null : Math.round(x * 1000) / 1000; }
function summary(sc, withInterval) {
  const ci = withInterval ? bootstrapInterval(sc.perFp) : null;
  return { flagged: sc.flagged, repeats: sc.repeats, rate: round(sc.rate), precision: round(sc.precision), briefed: sc.briefed, interval95: ci ? ci.map(round) : null };
}

function evaluate(sessions) {
  const ordered = [...sessions].sort((a, b) => a.at - b.at);
  const defaults = { halfLifeDays: CONSTANTS.HALF_LIFE_DAYS, minSessions: CONSTANTS.MIN_SESSIONS };
  const allRepeats = scoreArm('all', ordered, defaults).repeats;
  const enough = ordered.length >= MIN_SESSIONS_FOR_COMPARISON && allRepeats >= MIN_REPEATS_FOR_COMPARISON;
  const half = Math.floor(ordered.length / 2);
  const params = enough ? chooseParams(ordered, half) : defaults;
  const from = enough ? half : 1;
  const own = { all: () => true, thumbs: (fp) => kindOf(fp) === 'thumb', 'no-tool-failure': (fp) => kindOf(fp) !== 'tool-failure', frequency: () => true };
  const arms = {}; const union = {};
  for (const arm of ['all', 'thumbs', 'frequency', 'no-tool-failure']) {
    arms[arm] = summary(scoreArm(arm, ordered, params, { from, universe: own[arm] }), enough);
    union[arm] = summary(scoreArm(arm, ordered, params, { from }), enough);
  }
  return {
    status: enough ? 'comparison' : 'descriptive',
    note: enough ? 'Held-out second half; parameters chosen on the first half. A flagged repeat is not a prevented repeat.'
      : `Not enough history for a comparison (needs ${MIN_SESSIONS_FOR_COMPARISON} sessions and ${MIN_REPEATS_FOR_COMPARISON} repeats); counts only, no intervals.`,
    sessions: ordered.length, scoredFrom: from, params, arms, unionView: union,
  };
}

// Builds sessions from the stored signals and session list of one project folder.
function evaluateStore(dir) {
  const state = (() => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')); } catch { return { sessions: [] }; } })();
  const rows = readJsonl(path.join(dir, 'signals.jsonl'));
  const byId = new Map();
  for (const s of state.sessions || []) byId.set(s.sessionId, { id: s.sessionId, at: s.at, end: s.at, fingerprints: [] });
  for (const r of rows) {
    if (!byId.has(r.sessionId)) byId.set(r.sessionId, { id: r.sessionId, at: r.at, end: r.at, fingerprints: [] });
    const cur = byId.get(r.sessionId);
    cur.fingerprints.push(r.fingerprint);
    if (r.at > cur.end) cur.end = r.at;
  }
  return evaluate([...byId.values()]);
}

function pct(x) { return x == null ? 'n/a' : `${Math.round(x * 100)}%`; }
function formatReport(r) {
  const lines = [`ThumbGate foresight backtest (${r.status}, ${r.sessions} sessions): ${r.note}`];
  const row = (name, a) => `  ${name.padEnd(16)} flagged ${a.flagged}/${a.repeats} (${pct(a.rate)})${a.interval95 ? ` 95% ${pct(a.interval95[0])}-${pct(a.interval95[1])}` : ''}, precision ${pct(a.precision)} of ${a.briefed} briefed`;
  lines.push('Each arm on its own repeats:'); for (const [k, v] of Object.entries(r.arms)) lines.push(row(k, v));
  lines.push('Every arm on all-signal repeats (thumbs-only loses this view by construction):'); for (const [k, v] of Object.entries(r.unionView)) lines.push(row(k, v));
  lines.push('This measures "flagged before it recurred" in one project, not fewer mistakes.');
  return lines.join('\n');
}

module.exports = { evaluate, evaluateStore, formatReport, scoreArm, bootstrapInterval, chooseParams, lcg, MIN_SESSIONS_FOR_COMPARISON, MIN_REPEATS_FOR_COMPARISON };
