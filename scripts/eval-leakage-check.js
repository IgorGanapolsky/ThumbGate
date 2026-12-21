'use strict';

/**
 * eval-leakage-check.js: flag eval cases that are near-copies of a lesson or rule text.
 *
 * Idea from Google Research's Model Specializer (2026-12): data hygiene (for example
 * keeping one patient's records out of both train and test) belongs in the workflow,
 * not left to the reader. A lesson that quotes an eval command verbatim makes that
 * case a memorised answer, not evidence. Pure and advisory: it only reports overlaps.
 */

const DEFAULT_THRESHOLD = 0.8;

function tokens(text) {
  return new Set(String(text || '').toLowerCase().split(/[^a-z0-9_./-]+/).filter((t) => t.length > 1));
}

function jaccard(a, b) {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const t of a) if (b.has(t)) shared++;
  return shared / (a.size + b.size - shared);
}

/**
 * @param {{evalCases: Array<{id?: string, command?: string}>, lessons: Array<{id?: string, text?: string}>, threshold?: number}} input
 * @returns {{leaks: Array<{caseId: string, lessonId: string, similarity: number}>, clean: boolean}}
 */
function findEvalLeakage({ evalCases = [], lessons = [], threshold = DEFAULT_THRESHOLD } = {}) {
  const lessonTokens = lessons.map((l, i) => ({ id: l.id || `lesson-${i}`, set: tokens(l.text) }));
  const leaks = [];
  evalCases.forEach((c, i) => {
    const set = tokens(c.command);
    for (const lesson of lessonTokens) {
      const similarity = Math.round(jaccard(set, lesson.set) * 100) / 100;
      if (similarity >= threshold) leaks.push({ caseId: c.id || `case-${i}`, lessonId: lesson.id, similarity });
    }
  });
  return { leaks, clean: leaks.length === 0 };
}

module.exports = { findEvalLeakage, DEFAULT_THRESHOLD };
