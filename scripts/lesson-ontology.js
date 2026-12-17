#!/usr/bin/env node
'use strict';

/**
 * Governed Lesson Ontology (inspired by Databricks Unity Ontology + Kiro feedback).
 *
 * 1. Tiered knowledge: separates Governed (human-approved / confirmed prevention
 *    rules) from Drafts (single-turn observations or agent-contributed proposals
 *    awaiting human review).
 * 2. Usage & helpfulness attribution: tracks every lesson citation/injection in
 *    `lesson-usage.jsonl` and ties 👍 / 👎 outcomes to the actual lesson(s) or
 *    skill(s) used in the rated turn.
 * 3. Dead-lesson visibility & pruning: computes citation counts and helpfulness
 *    rates per lesson so never-used lessons can be pruned cleanly.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const USAGE_LOG_FILE = 'lesson-usage.jsonl';
const DRAFTS_FILE = 'lesson-drafts.jsonl';

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function readJsonl(filePath) {
  if (!fs.existsSync(filePath)) return [];
  return fs.readFileSync(filePath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    })
    .filter(Boolean);
}

function appendJsonl(filePath, record) {
  ensureDir(path.dirname(filePath));
  fs.appendFileSync(filePath, `${JSON.stringify(record)}\n`, 'utf8');
}

function writeJsonl(filePath, records) {
  ensureDir(path.dirname(filePath));
  const body = records.map((r) => JSON.stringify(r)).join('\n');
  fs.writeFileSync(filePath, body ? `${body}\n` : '', 'utf8');
}

function stableLessonKey(entry = {}) {
  if (entry.id && typeof entry.id === 'string') return entry.id;
  const text = String(entry.rule || entry.lesson || entry.title || entry.summary || '').trim().toLowerCase();
  const hash = crypto.createHash('sha1').update(text || 'empty').digest('hex').slice(0, 12);
  return `les_${hash}`;
}

/**
 * Classify a lesson/rule into 'governed' vs 'draft'.
 * Governed = explicitly published/approved, promoted gate rule, or >= 2 confirmed thumbs.
 * Draft = single unconfirmed observation or agent-proposed entry awaiting review.
 */
function classifyLessonTier(entry = {}) {
  const status = String(entry.status || '').toLowerCase();
  if (status === 'rejected' || status === 'archived') return 'archived';
  if (status === 'draft' || status === 'pending_review') return 'draft';
  if (
    status === 'governed'
    || status === 'published'
    || status === 'approved'
    || entry.approvedBy
    || entry.governed === true
    || entry.promoted === true
    || Number(entry.confirmedCount || entry.count || 0) >= 2
  ) {
    return 'governed';
  }
  return 'draft';
}

/**
 * Agent contributes a candidate lesson/playbook/definition as a draft for human review.
 */
function proposeLessonDraft(stateDir, draft = {}) {
  const text = String(draft.rule || draft.lesson || draft.summary || '').trim();
  if (!text) throw new Error('Draft lesson requires non-empty rule/lesson text');
  const record = {
    id: draft.id || `draft_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
    kind: draft.kind || 'playbook', // 'guardrail' | 'playbook' | 'definition'
    status: 'draft',
    rule: text,
    skill: draft.skill || null,
    sourceAgent: draft.sourceAgent || 'agent',
    sourceSessionId: draft.sourceSessionId || null,
    toolCalls: Array.isArray(draft.toolCalls) ? draft.toolCalls.slice(0, 8) : [],
    createdAt: new Date().toISOString(),
  };
  appendJsonl(path.join(stateDir, DRAFTS_FILE), record);
  return record;
}

function updateDraftStatus(stateDir, draftId, nextStatus, reviewer = 'human', editedRule = null) {
  const filePath = path.join(stateDir, DRAFTS_FILE);
  const rows = readJsonl(filePath);
  let updated = null;
  const next = rows.map((row) => {
    if (row.id !== draftId) return row;
    updated = {
      ...row,
      status: nextStatus,
      rule: editedRule && String(editedRule).trim() ? String(editedRule).trim() : row.rule,
      reviewedBy: reviewer,
      reviewedAt: new Date().toISOString(),
      governed: nextStatus === 'governed',
    };
    return updated;
  });
  if (updated) writeJsonl(filePath, next);
  return updated;
}

function approveDraftLesson(stateDir, draftId, reviewer = 'human', editedRule = null) {
  return updateDraftStatus(stateDir, draftId, 'governed', reviewer, editedRule);
}

function rejectDraftLesson(stateDir, draftId, reviewer = 'human') {
  return updateDraftStatus(stateDir, draftId, 'rejected', reviewer, null);
}

/**
 * Record that an agent cited/injected one or more lessons in a turn.
 */
function recordLessonUsage(stateDir, { sessionId = 'default', lessonIds = [], skill = null, action = null, timestamp = null } = {}) {
  const ids = [...new Set((Array.isArray(lessonIds) ? lessonIds : [lessonIds]).filter(Boolean))];
  if (!ids.length) return [];
  const ts = timestamp || new Date().toISOString();
  const events = ids.map((lessonId) => {
    const evt = {
      type: 'cited',
      lessonId,
      sessionId,
      skill: skill || null,
      action: action ? String(action).slice(0, 140) : null,
      timestamp: ts,
    };
    appendJsonl(path.join(stateDir, USAGE_LOG_FILE), evt);
    return evt;
  });
  return events;
}

/**
 * Attribute a human 👍 (up) or 👎 (down) signal to the exact lessons/skills
 * cited in the rated turn (or explicitly supplied lessonIds).
 */
function attributeFeedbackToLessons(stateDir, {
  signal,
  sessionId = 'default',
  lessonIds = null,
  skill = null,
  reason = '',
  timestamp = null,
} = {}) {
  const normalized = signal === 'up' || signal === 'positive' ? 'up' : 'down';
  const usagePath = path.join(stateDir, USAGE_LOG_FILE);
  let targets = Array.isArray(lessonIds) && lessonIds.length ? [...new Set(lessonIds)] : [];

  if (!targets.length) {
    const rows = readJsonl(usagePath);
    // Find the most recent cited lessons in this session
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const r = rows[i];
      if (r.type === 'cited' && r.sessionId === sessionId) {
        if (!targets.includes(r.lessonId)) targets.push(r.lessonId);
        if (targets.length >= 5) break;
      }
    }
  }

  const ts = timestamp || new Date().toISOString();
  const attributed = targets.map((lessonId) => {
    const evt = {
      type: 'feedback',
      lessonId,
      sessionId,
      signal: normalized,
      skill: skill || null,
      reason: String(reason || '').slice(0, 200),
      timestamp: ts,
    };
    appendJsonl(usagePath, evt);
    return evt;
  });
  return attributed;
}

/**
 * Aggregate usage counts, helpful/unhelpful attribution, and dead-lesson status.
 */
function summarizeLessonUsage(stateDir, lessons = []) {
  const usageRows = readJsonl(path.join(stateDir, USAGE_LOG_FILE));
  const draftRows = readJsonl(path.join(stateDir, DRAFTS_FILE));
  const byId = new Map();

  for (const l of [...lessons, ...draftRows]) {
    const id = stableLessonKey(l);
    const prev = byId.get(id) || {};
    const merged = { ...prev, ...l, id };
    byId.set(id, {
      ...merged,
      tier: classifyLessonTier(merged),
      citedCount: 0,
      helpfulCount: 0,
      unhelpfulCount: 0,
      lastCitedAt: null,
    });
  }

  for (const row of usageRows) {
    if (!row.lessonId) continue;
    if (!byId.has(row.lessonId)) {
      byId.set(row.lessonId, {
        id: row.lessonId,
        rule: row.lessonId,
        tier: 'draft',
        citedCount: 0,
        helpfulCount: 0,
        unhelpfulCount: 0,
        lastCitedAt: null,
      });
    }
    const item = byId.get(row.lessonId);
    if (row.type === 'cited') {
      item.citedCount += 1;
      item.lastCitedAt = row.timestamp || item.lastCitedAt;
    } else if (row.type === 'feedback') {
      if (row.signal === 'up') item.helpfulCount += 1;
      else item.unhelpfulCount += 1;
    }
  }

  const all = [...byId.values()]
    .filter((item) => item.tier !== 'archived')
    .map((item) => {
      const rated = item.helpfulCount + item.unhelpfulCount;
      const helpfulnessRate = rated > 0 ? Number((item.helpfulCount / rated).toFixed(3)) : null;
      const score = (item.tier === 'governed' ? 1000 : 0)
        + (item.helpfulCount * 10)
        + (item.citedCount * 2)
        - (item.unhelpfulCount * 5);
      return { ...item, helpfulnessRate, dead: item.citedCount === 0, score };
    })
    .sort((a, b) => b.score - a.score);

  return {
    governed: all.filter((x) => x.tier === 'governed'),
    drafts: all.filter((x) => x.tier === 'draft'),
    dead: all.filter((x) => x.dead),
    all,
  };
}

/**
 * Identify or prune unused (citedCount === 0) draft/unconfirmed lessons older than maxAgeDays.
 * Governed lessons are never auto-pruned unless includeGoverned is explicitly true.
 */
function pruneUnusedLessons(stateDir, { maxAgeDays = 14, dryRun = true, includeGoverned = false, nowMs = Date.now() } = {}) {
  const filePath = path.join(stateDir, DRAFTS_FILE);
  const rows = readJsonl(filePath);
  const summary = summarizeLessonUsage(stateDir, []);
  const citedById = new Map(summary.all.map((x) => [x.id, x.citedCount]));
  const cutoffMs = maxAgeDays * 24 * 60 * 60 * 1000;

  const pruned = [];
  const kept = [];
  for (const row of rows) {
    const tier = classifyLessonTier(row);
    const cited = citedById.get(row.id) || 0;
    const ageMs = row.createdAt ? Math.max(0, nowMs - Date.parse(row.createdAt)) : cutoffMs + 1;
    const eligible = cited === 0 && ageMs >= cutoffMs && (includeGoverned || tier === 'draft');
    if (eligible) pruned.push(row);
    else kept.push(row);
  }
  if (!dryRun && pruned.length > 0) writeJsonl(filePath, kept);
  return { dryRun, prunedCount: pruned.length, prunedIds: pruned.map((r) => r.id), keptCount: kept.length };
}

/**
 * Render tiered Kiro/agent steering markdown:
 * - Governed Rules FIRST (with citation & 👍/👎 counts)
 * - Drafts (Pending Human Review) in a separate lower section
 */
function renderTieredSteering(summary, { maxGoverned = 10, maxDrafts = 5, maxChars = 6000 } = {}) {
  const lines = [
    '# ThumbGate Active Lessons (Tiered Governance)',
    '',
    '## Governed Rules (Enforced / Approved)',
  ];
  const governed = (summary.governed || []).slice(0, maxGoverned);
  if (!governed.length) {
    lines.push('- _(No governed rules yet — approve drafts or confirm rules with 2+ thumbs.)_');
  } else {
    for (const item of governed) {
      const stats = `cited: ${item.citedCount}, 👍 ${item.helpfulCount}, 👎 ${item.unhelpfulCount}`;
      const skillTag = item.skill ? ` [${item.skill}]` : '';
      lines.push(`- **${item.rule}**${skillTag} _(${stats})_`);
    }
  }

  lines.push('', '## Drafts (Unconfirmed — Pending Human Review)');
  const drafts = (summary.drafts || []).slice(0, maxDrafts);
  if (!drafts.length) {
    lines.push('- _(No pending drafts.)_');
  } else {
    for (const item of drafts) {
      const stats = `cited: ${item.citedCount}, 👍 ${item.helpfulCount}, 👎 ${item.unhelpfulCount}`;
      lines.push(`- [DRAFT \`${item.id}\`] ${item.rule} _(${stats})_`);
    }
  }

  const deadCount = (summary.dead || []).length;
  if (deadCount > 0) {
    lines.push('', `_Unused lessons with 0 citations: ${deadCount}. Run \`thumbgate lessons --prune-unused\` to review._`);
  }

  let out = `${lines.join('\n')}\n`;
  if (out.length > maxChars) out = `${out.slice(0, maxChars - 20)}\n_(truncated)_\n`;
  return out;
}

module.exports = {
  USAGE_LOG_FILE,
  DRAFTS_FILE,
  stableLessonKey,
  classifyLessonTier,
  proposeLessonDraft,
  approveDraftLesson,
  rejectDraftLesson,
  recordLessonUsage,
  attributeFeedbackToLessons,
  summarizeLessonUsage,
  pruneUnusedLessons,
  renderTieredSteering,
};
