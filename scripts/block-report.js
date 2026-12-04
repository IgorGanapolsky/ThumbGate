'use strict';

// block-report — every block ThumbGate made, what happened next, and how many were false blocks.
// `npx thumbgate blocks [--since=7d] [--json] [--all]`
//
// Source: the append-only audit trail (<store>/audit-trail.jsonl, scripts/audit-trail.js). Every gate
// decision is already appended there; this report reads it, it never writes or rewrites it.
//
// Outcome of each block (same rule as the scorecard's false-block bar, proof-scorecard.computeFalseBlocks):
//   overridden      the same session overrode that gate within an hour (decision "override")
//   rerun-allowed   the same session ran the same command or file again within an hour and it was allowed
//   repeated        the same session hit the same gate on the same command again (counted once, as one incident)
//   held            nothing above: the block stood
// overridden + rerun-allowed are false blocks: the person (or the next call) showed the work was fine.
// "Routine work" leaves out the catastrophic default hard blocks (force-push, rm -rf ~, bulk destroy…),
// which are supposed to stop the call every time.

const path = require('node:path');
const sc = require('./proof-scorecard');

const DAY = 24 * 60 * 60 * 1000;
const WINDOW_MS = 60 * 60 * 1000;
const UNITS = { m: 60 * 1000, h: 60 * 60 * 1000, d: DAY, w: 7 * DAY };

/** "7d", "12h", "2w", "90m" → milliseconds; null when unreadable. */
function parseSince(text) {
  const m = /^(\d{1,4})\s*([mhdw])$/i.exec(String(text || '').trim());
  if (!m) return null;
  const ms = Number(m[1]) * UNITS[m[2].toLowerCase()];
  return ms > 0 ? ms : null;
}

function targetOf(row) {
  const input = row && row.toolInput;
  if (!input || typeof input !== 'object') return null;
  return input.command || input.file_path || input.path || null;
}

function projectOf(row) {
  return (row && (row.projectKey || row.project)) || null;
}

// Same session and same project (when both rows record them), so a retry in another project with the
// same relative command never marks this block as false.
function sameContext(a, b) {
  const pa = projectOf(a);
  const pb = projectOf(b);
  if (pa && pb && pa !== pb) return false;
  return !a.sessionId || !b.sessionId || a.sessionId === b.sessionId;
}

function incidentKey(row) {
  return `${row.sessionId || '-'}\u0000${projectOf(row) || '-'}\u0000${row.gateId}\u0000${targetOf(row) || ''}`;
}

// What happened after this deny, up to the next deny of the same call (that one decides for itself).
function outcomeOf(rows, i) {
  const deny = rows[i];
  const target = targetOf(deny);
  const key = incidentKey(deny);
  for (let j = i + 1; j < rows.length && rows[j].at - deny.at <= WINDOW_MS; j += 1) {
    const later = rows[j];
    if (!sameContext(deny, later)) continue;
    if (later.decision === 'deny' && later.gateId && incidentKey(later) === key) return 'held';
    const laterGate = later.override && later.override.gateId ? later.override.gateId : later.gateId;
    if (later.decision === 'override' && laterGate === deny.gateId) return 'overridden';
    if (target && ['allow', 'warn'].includes(later.decision) && targetOf(later) === target) return 'rerun-allowed';
  }
  return 'held';
}

/**
 * @param {object} opts
 * @param {Array} opts.rows audit rows with numeric `at`, oldest first (proof-scorecard.loadAudit shape)
 * @param {Set<string>} [opts.hardBlockIds] catastrophic gate ids left out of "routine work"
 */
function summarizeBlocks({ rows, hardBlockIds = new Set(), sinceMs, now = Date.now() }) {
  const incidents = [];
  const lastIncident = new Map();
  let warns = 0;
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (row.decision === 'warn') warns += 1;
    if (row.decision !== 'deny' || !row.gateId) continue;
    const target = targetOf(row);
    const key = incidentKey(row);
    const outcome = outcomeOf(rows, i);
    const open = lastIncident.get(key);
    // A run of denies on the same call is one incident; its outcome is what finally happened. An incident
    // that already ended (overridden or re-run and allowed) stays closed: a later deny starts a new one.
    if (open && open.outcome === 'held' && row.at - open.lastAt <= WINDOW_MS) {
      open.repeats += 1;
      open.lastAt = row.at;
      open.outcome = outcome;
      continue;
    }
    const incident = {
      at: new Date(row.at).toISOString(),
      lastAt: row.at,
      gateId: row.gateId,
      toolName: row.toolName || null,
      target: target ? String(target).slice(0, 160) : null,
      sessionId: row.sessionId || null,
      project: row.projectKey || row.project || null,
      routine: !hardBlockIds.has(row.gateId),
      repeats: 0,
      outcome,
    };
    incidents.push(incident);
    lastIncident.set(key, incident);
  }

  const byGate = new Map();
  const totals = { blocks: 0, held: 0, overridden: 0, rerunAllowed: 0, falseBlocks: 0 };
  const routine = { blocks: 0, falseBlocks: 0 };
  for (const inc of incidents) {
    const isFalse = inc.outcome !== 'held';
    totals.blocks += 1;
    if (inc.outcome === 'held') totals.held += 1;
    if (inc.outcome === 'overridden') totals.overridden += 1;
    if (inc.outcome === 'rerun-allowed') totals.rerunAllowed += 1;
    if (isFalse) totals.falseBlocks += 1;
    if (inc.routine) {
      routine.blocks += 1;
      if (isFalse) routine.falseBlocks += 1;
    }
    const g = byGate.get(inc.gateId) || { gateId: inc.gateId, routine: inc.routine, blocks: 0, falseBlocks: 0, held: 0 };
    g.blocks += 1;
    if (isFalse) g.falseBlocks += 1; else g.held += 1;
    byGate.set(inc.gateId, g);
  }
  const pct = (n, d) => (d ? Math.round((n / d) * 1000) / 10 : null);
  totals.falseBlockPct = pct(totals.falseBlocks, totals.blocks);
  routine.falseBlockPct = pct(routine.falseBlocks, routine.blocks);
  for (const inc of incidents) delete inc.lastAt;
  return {
    since: new Date(now - sinceMs).toISOString(),
    until: new Date(now).toISOString(),
    totals,
    routine,
    warnings: warns,
    byGate: [...byGate.values()].sort((a, b) => b.falseBlocks - a.falseBlocks || b.blocks - a.blocks),
    blocks: incidents,
  };
}

function defaultStores({ all = false, env = process.env } = {}) {
  const { resolveFeedbackDir } = require('./feedback-paths');
  const current = [];
  try { current.push(resolveFeedbackDir()); } catch { /* no local store */ }
  if (!all) return current;
  return [...new Set([...current, ...sc.listStores({ env })].map((d) => path.resolve(d)))];
}

function hardBlockIds() {
  try { return new Set(require('./gates-engine').DEFAULT_HARD_BLOCK_GATE_IDS); } catch { return new Set(); }
}

function buildBlockReport({ sinceMs = 7 * DAY, all = false, stores, now = Date.now(), env = process.env } = {}) {
  const dirs = stores || defaultStores({ all, env });
  const rows = sc.loadAudit(dirs, now - sinceMs).filter((r) => r.at <= now);
  return { stores: dirs, ...summarizeBlocks({ rows, hardBlockIds: hardBlockIds(), sinceMs, now }) };
}

function formatBlockReport(report, { limit = 20 } = {}) {
  const t = report.totals;
  const r = report.routine;
  const lines = [];
  lines.push(`ThumbGate blocks since ${report.since.slice(0, 16).replace('T', ' ')} UTC`);
  if (!t.blocks) {
    lines.push('  no blocks in this window.');
    lines.push(`  warnings: ${report.warnings}`);
    return lines.join('\n');
  }
  lines.push(`  blocks: ${t.blocks}  held: ${t.held}  overridden: ${t.overridden}  re-run and allowed: ${t.rerunAllowed}`);
  lines.push(`  false blocks: ${t.falseBlocks} of ${t.blocks} (${t.falseBlockPct}%)`);
  lines.push(`  routine work (catastrophic gates left out): ${r.falseBlocks} false of ${r.blocks} blocks${r.blocks ? ` (${r.falseBlockPct}%)` : ''}`);
  lines.push(`  warnings (not blocked): ${report.warnings}`);
  lines.push('  by gate:');
  for (const g of report.byGate.slice(0, 10)) {
    lines.push(`    ${g.gateId}${g.routine ? '' : ' (catastrophic)'}: ${g.blocks} blocks, ${g.falseBlocks} false, ${g.held} held`);
  }
  lines.push(`  latest ${Math.min(limit, report.blocks.length)}:`);
  for (const b of report.blocks.slice(-limit).reverse()) {
    const reps = b.repeats ? ` (x${b.repeats + 1})` : '';
    lines.push(`    ${b.at.slice(0, 16).replace('T', ' ')}  ${b.gateId}  ${b.outcome}${reps}  ${b.target || b.toolName || ''}`.trimEnd());
  }
  lines.push('  false block = overridden, or the same call re-run and allowed, within an hour in the same session.');
  return lines.join('\n');
}

function blocksCmd(argv = []) {
  const arg = (name) => {
    const hit = argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
    if (!hit) return undefined;
    if (hit.includes('=')) return hit.slice(hit.indexOf('=') + 1);
    const next = argv[argv.indexOf(hit) + 1];
    return next && !next.startsWith('--') ? next : true;
  };
  if (arg('log')) {
    // The one-line-per-block log (scripts/block-log.js): what was blocked and why, newest last.
    const blockLog = require('./block-log');
    const lines = blockLog.readBlockLog({ limit: Number(arg('limit')) || 50 });
    process.stdout.write(lines.length ? `${lines.join('\n')}\n` : `No blocks logged yet (${blockLog.blockLogPath()}).\n`);
    return;
  }
  const sinceText = arg('since');
  const sinceMs = sinceText === undefined ? 7 * DAY : parseSince(sinceText);
  if (!sinceMs) {
    process.stderr.write('Usage: npx thumbgate blocks [--since=7d] [--all] [--json]   (--since takes 90m, 12h, 7d or 2w)\n');
    process.exitCode = 1;
    return null;
  }
  const report = buildBlockReport({ sinceMs, all: Boolean(arg('all')) });
  process.stdout.write(argv.includes('--json') ? `${JSON.stringify(report, null, 2)}\n` : `${formatBlockReport(report)}\n`);
  return report;
}

module.exports = { WINDOW_MS, parseSince, targetOf, outcomeOf, summarizeBlocks, buildBlockReport, formatBlockReport, blocksCmd };
