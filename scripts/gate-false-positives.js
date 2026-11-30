'use strict';

// Is ThumbGate helping? (2026-11-30 user report: "nobody can answer 'is it improving you' with a
// number".) Two numbers, both read from logs ThumbGate already writes:
//
//  1. Blocks later overridden. A deny counts as a likely false positive when, within the window,
//     the same gate was overridden (satisfy_gate / CLI override) or the same command was run again
//     and allowed. Same session when both rows carry one.
//  2. Lessons retrieved, and how often the same mistake class came back afterwards
//     (scripts/lesson-effect.js, which now also counts MCP retrieve_lessons calls).
//
// Assumption, stated so the number is read correctly: an override is a person or agent saying the
// block was wrong. Some overrides are deliberate exceptions to a correct block, so this is an upper
// bound on false positives, not a verdict.
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_WINDOW_MS = 60 * 60 * 1000;

function readJsonl(filePath) {
  let text = '';
  try { text = fs.readFileSync(filePath, 'utf8'); } catch { return []; }
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { /* torn line */ }
  }
  return rows;
}

function commandOf(row) {
  const input = row && row.toolInput;
  if (!input || typeof input !== 'object') return '';
  return String(input.command || input.file_path || input.path || '').trim();
}

function overrideGateId(row) {
  if (!row) return null;
  if (row.override && typeof row.override === 'object') return row.override.gateId || row.gateId || null;
  return row.gateId || null;
}

function sameSession(a, b) {
  return !a.sessionId || !b.sessionId || a.sessionId === b.sessionId;
}

function computeBlockOverrides(rows, { windowMs = DEFAULT_WINDOW_MS } = {}) {
  const events = rows
    .map((row) => ({ ...row, at: Date.parse(row.timestamp || '') }))
    .filter((row) => Number.isFinite(row.at))
    .sort((a, b) => a.at - b.at);
  const byGate = new Map();
  let blocks = 0;
  let overridden = 0;
  for (let i = 0; i < events.length; i += 1) {
    const deny = events[i];
    if (deny.decision !== 'deny' || !deny.gateId) continue;
    blocks += 1;
    const command = commandOf(deny);
    let hit = false;
    for (let j = i + 1; j < events.length && events[j].at - deny.at <= windowMs; j += 1) {
      const later = events[j];
      if (!sameSession(deny, later)) continue;
      if (later.decision === 'override' && overrideGateId(later) === deny.gateId) { hit = true; break; }
      if (command && ['allow', 'warn'].includes(later.decision) && later.toolName === deny.toolName && commandOf(later) === command) {
        hit = true;
        break;
      }
    }
    const entry = byGate.get(deny.gateId) || { gateId: deny.gateId, blocks: 0, overridden: 0 };
    entry.blocks += 1;
    if (hit) { entry.overridden += 1; overridden += 1; }
    byGate.set(deny.gateId, entry);
  }
  const rate = (n, d) => (d === 0 ? null : Math.round((n / d) * 1000) / 10);
  const gates = [...byGate.values()]
    .map((g) => ({ ...g, overriddenPct: rate(g.overridden, g.blocks) }))
    .sort((a, b) => b.overridden - a.overridden || b.blocks - a.blocks);
  return { blocks, overridden, overriddenPct: rate(overridden, blocks), gates };
}

function buildEffectReport({ feedbackDir, auditLogPath, downs = [], lessonEffect = null, windowMs } = {}) {
  const { readInjections, computeLessonEffect } = require('./lesson-effect');
  const auditPath = auditLogPath || path.join(feedbackDir, 'audit-trail.jsonl');
  const injections = readInjections([feedbackDir]);
  const bySurface = {};
  for (const line of readJsonl(path.join(feedbackDir, 'lesson-injections.jsonl'))) {
    const surface = line.surface || 'prompt';
    bySurface[surface] = (bySurface[surface] || 0) + 1;
  }
  return {
    lessons: { ...(lessonEffect || computeLessonEffect(injections, downs)), bySurface },
    blocks: computeBlockOverrides(readJsonl(auditPath), { windowMs }),
  };
}

function formatEffectReport(report) {
  const { lessons, blocks } = report;
  const lines = ['ThumbGate effect'];
  lines.push(`  Lessons retrieved: ${lessons.injections}${Object.keys(lessons.bySurface).length ? ` (${Object.entries(lessons.bySurface).map(([k, v]) => `${k} ${v}`).join(', ')})` : ''}`);
  lines.push(`  Same mistake came back after a lesson: ${lessons.repeatMisses}${lessons.repeatMissesPer100 == null ? '' : ` (${lessons.repeatMissesPer100} per 100)`}`);
  lines.push(`  Blocks: ${blocks.blocks}, later overridden (likely false positives): ${blocks.overridden}${blocks.overriddenPct == null ? '' : ` (${blocks.overriddenPct}%)`}`);
  for (const gate of blocks.gates.filter((g) => g.overridden > 0).slice(0, 5)) {
    lines.push(`    ${gate.gateId}: ${gate.overridden}/${gate.blocks} overridden`);
  }
  return lines.join('\n');
}

module.exports = { computeBlockOverrides, buildEffectReport, formatEffectReport, DEFAULT_WINDOW_MS };
