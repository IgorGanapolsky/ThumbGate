'use strict';
/**
 * Model Specializer steals (Google Research, Dec 2026) for ThumbGate evals.
 * Auditor veto, leakage-safe group splits, metric selection,
 * baseline-keep, APO vs SFT routing. Library surface; no claims of
 * fine-tuning anything — routing/audit only.
 */
const crypto = require('node:crypto');

function hash01(str) {
  const h = crypto.createHash('sha256').update(String(str)).digest();
  return h.readUInt32BE(0) / 0xffffffff;
}

/** Dedupe exact rows, then split by group so no group leaks across splits. */
function groupSplit(rows, { groupKey = 'group', testRatio = 0.2, seed = 'thumbgate' } = {}) {
  const seen = new Set(); const deduped = []; let duplicatesRemoved = 0;
  for (const r of rows || []) {
    const k = JSON.stringify(r);
    if (seen.has(k)) { duplicatesRemoved++; continue; }
    seen.add(k); deduped.push(r);
  }
  const train = []; const test = [];
  for (const r of deduped) {
    const g = r[groupKey] ?? r.id ?? JSON.stringify(r);
    (hash01(`${seed}:${g}`) < testRatio ? test : train).push(r);
  }
  const trainGroups = new Set(train.map(r => String(r[groupKey] ?? r.id)));
  const overlap = [...new Set(test.map(r => String(r[groupKey] ?? r.id)))].filter(g => trainGroups.has(g));
  return { train, test, duplicatesRemoved, groupOverlap: overlap, leakageSafe: overlap.length === 0 };
}

/** Reject raw accuracy on imbalanced data (Civil Comments lesson: 99.8% by predicting safe). */
function selectMetric(classCounts = {}) {
  const counts = Object.values(classCounts).filter(n => n > 0);
  if (counts.length < 2) return { metric: 'macro-F1', rejected: ['accuracy'], reason: 'single/empty class: accuracy meaningless' };
  const ratio = Math.max(...counts) / Math.min(...counts);
  if (ratio >= 20) return { metric: 'macro-F1', rejected: ['accuracy'], imbalanceRatio: ratio, reason: `imbalance ${ratio.toFixed(1)}:1 — raw accuracy rewards majority-only prediction` };
  return { metric: 'macro-F1', rejected: [], imbalanceRatio: ratio, reason: 'balanced enough; macro-F1 still guards rare-class regressions' };
}

/** Keep untuned baseline whenever tuning does not beat it by minGain. */
function keepBaseline({ baseline, candidate, minGain = 0 } = {}) {
  if (typeof baseline !== 'number' || typeof candidate !== 'number')
    return { keep: 'baseline', reason: 'missing numeric score — never ship unmeasured candidate' };
  const gain = candidate - baseline;
  return gain > minGain
    ? { keep: 'candidate', gain, reason: `candidate beats baseline by ${gain}` }
    : { keep: 'baseline', gain, reason: 'tuning did not help — retain untuned baseline (BillSum lesson)' };
}

/** Route APO vs SFT vs traditional ML. APO first when cheap/safe; SFT needs data+format. */
function routeSpecialization({ taskType = 'classification', labeledExamples = 0, strictFormat = false, freeform = false, promptConflict = false, tabular = false } = {}) {
  if (tabular) return { route: 'traditional-ml', reason: 'tabular data: traditional baseline before LLM tuning' };
  if (freeform || taskType === 'summarization') return { route: 'APO', reason: 'free-form generation: SFT overfits style/hallucinates (Cochrane lesson)' };
  if (promptConflict) return { route: 'APO', reason: 'conflicting instructions: fix prompt format before training on it (MedFact lesson)' };
  if (labeledExamples < 200) return { route: 'APO', reason: 'too few labeled examples for SFT; prompt optimization is the cheap probe' };
  if (strictFormat || ['classification', 'extraction'].includes(taskType))
    return { route: 'SFT', reason: 'enough labeled examples + structured output: SFT earns its cost' };
  return { route: 'APO', reason: 'default probe: APO first, escalate to SFT only on measured plateau' };
}

/**
 * Auditor veto: every claimed metric must ground in an execution receipt;
 * any ignored hazard or single methodological flaw vetoes the whole run.
 */
function auditorVeto({ claimed = {}, receipts = {}, hazards = [], hazardsAddressed = [] } = {}) {
  const flaws = [];
  for (const [k, v] of Object.entries(claimed)) {
    if (!(k in receipts)) flaws.push(`unreceipted claim: ${k}=${v}`);
    else if (receipts[k] !== v) flaws.push(`claim/receipt mismatch: ${k} claimed ${v} receipt ${receipts[k]}`);
  }
  for (const h of hazards) if (!hazardsAddressed.includes(h)) flaws.push(`ignored hazard: ${h}`);
  return { veto: flaws.length > 0, flaws, verdict: flaws.length ? 'VETO — do not present gains' : 'PASS — claims grounded in receipts' };
}

function auditRun(input = {}) {
  const split = groupSplit(input.rows || [], input.split || {});
  const metric = selectMetric(input.classCounts || {});
  const routing = routeSpecialization(input.task || {});
  const baseline = keepBaseline(input.scores || {});
  const hazards = [...(input.hazards || [])];
  if (!split.leakageSafe) hazards.push('group leakage across splits');
  if (metric.rejected.includes('accuracy') && input.requestedMetric === 'accuracy') hazards.push('raw accuracy on imbalanced data');
  const auditor = auditorVeto({ claimed: input.claimed || {}, receipts: input.receipts || {}, hazards, hazardsAddressed: input.hazardsAddressed || [] });
  return { split: { train: split.train.length, test: split.test.length, duplicatesRemoved: split.duplicatesRemoved, leakageSafe: split.leakageSafe }, metric, routing, baseline, auditor };
}

module.exports = { groupSplit, selectMetric, keepBaseline, routeSpecialization, auditorVeto, auditRun };
