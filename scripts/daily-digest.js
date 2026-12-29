#!/usr/bin/env node
'use strict';
const { generateOrgDashboard } = require('./org-dashboard');
const { deliver } = require('./webhook-delivery');
const { readAuditLog } = require('./audit-trail');
const { createSchedule } = require('./schedule-manager');
// The org dashboard counts the whole audit log, so recount inside the window before saying "daily" or "this week".
// The log writes "deny" before the default posture turns a deny into a warning, so a deny here can be a call
// that ran. Say "flagged", never "blocked", until the recorder keeps the final answer.
function windowedDashboard(windowHours) {
  const db = generateOrgDashboard({ windowHours, proOverride: true });
  const cutoff = Date.now() - windowHours * 3600000;
  const entries = readAuditLog().filter((e) => Date.parse(e.timestamp) >= cutoff);
  const counts = { allow: 0, deny: 0, warn: 0 };
  const byGate = new Map();
  for (const e of entries) {
    if (!Object.hasOwn(counts, e.decision)) continue;
    counts[e.decision] += 1;
    if (!e.gateId || e.decision === 'allow') continue;
    const gate = byGate.get(e.gateId) || { gateId: e.gateId, blocked: 0, warned: 0 };
    gate[e.decision === 'deny' ? 'blocked' : 'warned'] += 1;
    byGate.set(e.gateId, gate);
  }
  const judged = counts.allow + counts.deny + counts.warn;
  return {
    ...db,
    totalToolCalls: entries.length,
    totalBlocked: counts.deny,
    totalWarned: counts.warn,
    totalAllowed: counts.allow,
    orgAdherenceRate: judged > 0 ? Math.round((counts.allow / judged) * 10000) / 100 : 100,
    topBlockedGates: [...byGate.values()].sort((a, b) => b.blocked - a.blocked || b.warned - a.warned).slice(0, 10),
  };
}
function formatDailyDigest(d) { const title = `ThumbGate Daily Digest — ${new Date().toISOString().slice(0, 10)}`; const lines = [`Agents: ${d.activeAgents} active / ${d.totalAgents} total`, `Tool calls: ${d.totalToolCalls}`, `Flagged by a blocking rule: ${d.totalBlocked} (may include calls that ran with a warning) | Warned: ${d.totalWarned} | Allowed: ${d.totalAllowed}`, `Adherence: ${d.orgAdherenceRate}%`]; if (d.topBlockedGates && d.topBlockedGates.length > 0) { lines.push('', 'Top flagged gates:'); for (const g of d.topBlockedGates.slice(0, 3)) lines.push(`  - ${g.gateId}: ${g.blocked} flagged, ${g.warned} warned`); } if (d.openHolds && d.openHolds.length > 0) { lines.push('', `Waiting on a person (${d.openHolds.length}):`); for (const h of d.openHolds.slice(0, 3)) lines.push(`  - ${h.what}${h.since ? ` (since ${h.since.slice(0, 10)})` : ''}`); lines.push('  Clear with: thumbgate holds release'); } if (d.riskAgents && d.riskAgents.length > 0) { lines.push('', 'Risk agents (low adherence):'); for (const a of d.riskAgents.slice(0, 3)) lines.push(`  - ${a.id}: ${a.adherenceRate}% adherence (${a.toolCalls} calls)`); } return { title, message: lines.join('\n') }; }
// Held steps (a thumbs-down pause) that still need a person. Never throws: a missing project store means none.
function listOpenHolds({ feedbackDir, cwd } = {}) {
  try {
    const dir = feedbackDir || require('./feedback-paths').resolveFeedbackDir({ cwd: cwd || process.cwd() });
    return require('./send-gate').listHolds({ feedbackDir: dir }).holds.map((h) => ({
      what: h.kind === 'post' ? `new chat posts${h.chatKey ? ` (${h.chatKey})` : ''}` : String(h.signature || h.toolName || 'a held step').slice(0, 80),
      since: h.createdAt || '',
    }));
  } catch { return []; }
}
async function sendDailyDigest({ platform, webhookUrl, windowHours = 24, feedbackDir }) { const db = { ...windowedDashboard(windowHours), openHolds: listOpenHolds({ feedbackDir }) }; const { title, message } = formatDailyDigest(db); const delivery = await deliver(platform, webhookUrl, title, message); return { title, message, delivery }; }
function createDailyDigestSchedule({ platform, webhookUrl, time = '9:00' }) { const cmd = [`const d = require(${JSON.stringify(__filename)});`, `d.sendDailyDigest(${JSON.stringify({ platform, webhookUrl })})`, '.then(r => { process.stdout.write(JSON.stringify(r, null, 2) + "\\n"); })', '.catch(e => { process.stderr.write(e.message + "\\n"); process.exit(1); });'].join(' '); return createSchedule({ id: 'thumbgate-daily-digest', name: 'ThumbGate Daily Digest', description: `Daily ${platform} digest at ${time}`, schedule: `daily ${time}`, command: cmd }); }
// Build-in-public stats post generator.
//
// SUPPRESSION CONTRACT (added 2026-04-21 after a zero-stats Bluesky incident
// where a "0 mistakes, ~0 hours" post shipped publicly — the CEO flagged it as
// a disaster). When nothing was flagged in the window we refuse to produce a
// publishable post. Callers MUST check `suppressed` before publishing.
// The `post` field is still returned for logging/observability, but must
// not be posted to any public channel when suppressed is true.
function generateWeeklyStatsPost({ periodDays = 7 } = {}) {
  const db = windowedDashboard(periodDays * 24);
  const stats = {
    flaggedCount: db.totalBlocked + db.totalWarned,
    activeAgents: db.activeAgents,
    adherenceRate: db.orgAdherenceRate,
    topGate: db.topBlockedGates.length > 0 ? db.topBlockedGates[0].gateId : null,
  };

  const lines = [
    `This week ThumbGate's rules flagged ${stats.flaggedCount} tool ${stats.flaggedCount === 1 ? 'call' : 'calls'} before they ran.`,
  ];
  if (stats.activeAgents > 0) {
    lines.push(`${stats.activeAgents} agents running at ${stats.adherenceRate}% adherence.`);
  }
  if (stats.topGate) lines.push(`Most active gate: ${stats.topGate}`);
  lines.push('', 'Pre-action gates > post-mortem fixes.');

  if (stats.flaggedCount === 0) {
    return {
      post: lines.join('\n'),
      stats,
      suppressed: true,
      suppressedReason: `no activity in ${periodDays}-day window (nothing flagged) — refusing to publish zero-stats post`,
    };
  }

  return { post: lines.join('\n'), stats, suppressed: false };
}
module.exports = { listOpenHolds, formatDailyDigest, sendDailyDigest, createDailyDigestSchedule, generateWeeklyStatsPost };
