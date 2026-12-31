'use strict';

// AGENT-3667, 24 Nov 2026 (faults brief, item D): did a lesson help? For each injection (lesson-injections.jsonl,
// written by prompt-lessons.js) check whether the same mistake class came back: a later thumbs-down from the person
// that shares a specific tag with the injected lesson. Reported as repeat misses per 100 injections.
//
// Assumptions, stated so the number is read correctly:
//  - "same mistake class" means a shared tag that is not one of the generic capture tags below;
//  - a later thumbs-down counts once per injection, however many tags it shares;
//  - an injection with no specific tag cannot be matched, so it counts in the denominator and never as a repeat.
const fs = require('node:fs');
const path = require('node:path');

const INJECTION_LOG = 'lesson-injections.jsonl';
const GENERIC_TAGS = new Set([
  'thumbs-down', 'thumbs-up', 'user-prompt-thumbs', 'feedback', 'negative', 'positive', 'human', 'user', 'agent',
  'claude-history-sync', 'auto-captured', 'mistake', 'lesson', 'general',
  // Capture-path tags (2 Dec 2026: on 80 of 119 real thumbs-downs, so every later thumb "repeated" every lesson).
  'auto-capture-fallback', 'rest-fallback',
]);

function specificTags(tags) {
  return (Array.isArray(tags) ? tags : []).map((tag) => String(tag).toLowerCase()).filter((tag) => tag && !GENERIC_TAGS.has(tag));
}

function readInjections(dirs) {
  const rows = [];
  for (const dir of new Set((dirs || []).map((d) => path.resolve(d)))) {
    let text = '';
    try { text = fs.readFileSync(path.join(dir, INJECTION_LOG), 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line);
        const at = Date.parse(row.injectedAt || '');
        if (Number.isFinite(at)) rows.push({ at, sessionId: row.sessionId || '', lessonId: row.lessonId || '', tags: specificTags(row.tags), terms: Array.isArray(row.terms) ? row.terms.map(String) : [], heldOut: row.heldOut === true, holdoutArm: row.holdoutArm === 'shown' || row.holdoutArm === 'held' ? row.holdoutArm : '', dose: Number.isInteger(row.dose) && row.dose >= 0 ? row.dose : null, rank: Number.isInteger(row.rank) ? row.rank : null });
      } catch { /* a torn line is skipped */ }
    }
  }
  return rows;
}

// Words of 4+ letters, so a thumbs-down's text can be compared with the injected lesson's words.
const TEXT_STOP = new Set(['that', 'this', 'with', 'from', 'have', 'were', 'when', 'what', 'your', 'about', 'into', 'than', 'then', 'them', 'they', 'there', 'their', 'thumbs', 'down', 'reply', 'request', 'agent', 'claude', 'user', 'worked', 'approved', 'approach', 'blocked']);
function textTerms(text) {
  const out = new Set();
  for (const word of String(text || '').toLowerCase().split(/[^a-z0-9]+/)) if (word.length >= 4 && !TEXT_STOP.has(word)) out.add(word);
  return out;
}
// Shared words that make a later thumbs-down "the same mistake" when no specific tag links them (1 Dec 2026: the
// self-review said 0 repeat misses per 100 after the agent lied to the same person twice; neither thumb had a tag).
const MIN_SHARED_TERMS = 3;
// A word match only links a thumbs-down to a lesson injected in the 7 days before it, and only to the nearest such
// injection, so one thumbs-down on a common topic cannot mark every earlier injection as missed.
const WORD_MATCH_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

// downs: [{ at: ms, tags: [...], text?: string }] — the person's thumbs-downs (and the agent's own records of them).
// downs null/undefined means the thumbs could not be read: the dose analysis then says so instead of reporting a
// shape from no outcomes. options.now closes the dose window (defaults to the current time).
function prepareDowns(downs) {
  return (Array.isArray(downs) ? downs : []).map((down) => ({ at: down.at, tags: specificTags(down.tags), terms: textTerms(down.text) }));
}

// Indexes of the injections that a later thumbs-down shows did not stop the mistake. `nearestOnly` (used to demote
// lessons) credits each thumbs-down to the one nearest earlier showing that shares a tag, within a week, so one
// late failure cannot mark every earlier showing as a repeat (Codex on #5636).
function repeatedInjections(injections, prepared, { nearestOnly = false } = {}) {
  const repeated = new Set();
  if (nearestOnly) {
    for (const down of prepared) {
      if (down.tags.length === 0) continue;
      let nearest = -1;
      injections.forEach((injection, i) => {
        if (injection.heldOut || !(injection.at < down.at && down.at - injection.at <= WORD_MATCH_WINDOW_MS)) return;
        if (!injection.tags.some((tag) => down.tags.includes(tag))) return;
        if (nearest === -1 || injection.at > injections[nearest].at) nearest = i;
      });
      if (nearest !== -1) repeated.add(nearest);
    }
  } else {
    // Field report, 8 Dec 2026: "mistake repeated after 76.7% of 665 lessons shown". Any thumbs-down sharing a tag,
    // however many weeks later, marked every earlier showing of every lesson with that tag. A repeat now needs the
    // same topic (a shared specific tag) inside the 7-day window, and one thumbs-down credits only the most recent
    // showing of each lesson, so a common tag cannot fill the numerator.
    for (const down of prepared) {
      if (down.tags.length === 0) continue;
      const nearestByLesson = new Map();
      injections.forEach((injection, i) => {
        if (!(injection.at < down.at && down.at - injection.at <= WORD_MATCH_WINDOW_MS)) return;
        if (!injection.tags.some((tag) => down.tags.includes(tag))) return;
        const key = injection.lessonId ? `${injection.lessonId}:${injection.heldOut ? "held" : "shown"}` : `#${i}`;
        const seen = nearestByLesson.get(key);
        if (seen === undefined || injection.at > injections[seen].at) nearestByLesson.set(key, i);
      });
      for (const i of nearestByLesson.values()) repeated.add(i);
    }
  }
  for (const down of prepared) {
    if (down.terms.size === 0) continue;
    let nearest = -1;
    injections.forEach((injection, i) => {
      const terms = Array.isArray(injection.terms) ? injection.terms : [];
      if (!(injection.at < down.at && down.at - injection.at <= WORD_MATCH_WINDOW_MS)) return;
      if (terms.filter((t) => down.terms.has(t)).length < MIN_SHARED_TERMS) return;
      if (nearest === -1 || injection.at > injections[nearest].at) nearest = i;
    });
    if (nearest !== -1) repeated.add(nearest);
  }
  return repeated;
}

function computeLessonEffect(injections, downs, options = {}) {
  const thumbsRead = Array.isArray(downs);
  const prepared = prepareDowns(downs);
  const repeated = repeatedInjections(injections, prepared);
  // Held-out rows (prompt-lessons.js, THUMBGATE_LESSON_HOLDOUT) were matched but not shown: kept out of the
  // injected counts. Worth compares only rows logged while the experiment ran (holdoutArm 'shown' vs 'held'), so
  // older injections and MCP retrievals, which were never randomized, cannot stand in for the shown arm.
  const per100 = (n, d) => (d === 0 ? null : Math.round((n / d) * 1000) / 10);
  let injected = 0;
  let injectedRepeats = 0;
  const arms = { shown: 0, shownRepeats: 0, held: 0, heldRepeats: 0 };
  injections.forEach((injection, i) => {
    const hit = repeated.has(i);
    if (!injection.heldOut) { injected += 1; if (hit) injectedRepeats += 1; }
    // With the dose experiment a shown prompt may log 1 lesson and a held one 3; compare top lessons only.
    if (Number.isInteger(injection.rank) && injection.rank > 1) return;
    if (injection.holdoutArm === 'held' || (injection.heldOut && !injection.holdoutArm)) { arms.held += 1; if (hit) arms.heldRepeats += 1; }
    else if (injection.holdoutArm === 'shown') { arms.shown += 1; if (hit) arms.shownRepeats += 1; }
  });
  // Where to fix first: the topic (first specific tag) whose lessons were shown and then repeated most often.
  const byTopic = new Map();
  injections.forEach((injection, i) => {
    if (injection.heldOut || !repeated.has(i)) return;
    const topic = injection.tags[0];
    if (topic) byTopic.set(topic, (byTopic.get(topic) || 0) + 1);
  });
  const topRepeats = [...byTopic.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 3)
    .map(([topic, repeats]) => ({ topic, repeats }));
  const result = {
    injections: injected,
    repeatMisses: injectedRepeats,
    repeatMissesPer100: per100(injectedRepeats, injected),
    topRepeats,
  };
  if (arms.held > 0) result.holdout = lessonWorth(arms);
  if (injections.some((injection) => injection.dose != null)) {
    result.dose = thumbsRead ? lessonDose(injections, prepared, { now: options.now }) : { shape: 'unavailable' };
  }
  return result;
}

// How many lessons to show (after Hochlehnert et al., "Video models are in-context learners", arXiv 2611.40122):
// the paper reads error against the number of in-context examples k, fits a power law over k >= 1 and reports the
// change per doubling of k. It found one example often does most of the work, and U-shaped curves where more
// examples interfere. Here a unit is the top-ranked lesson of one prompt logged under THUMBGATE_LESSON_DOSE; it is
// the same lesson whatever the dose, so the arms differ only in how many other lessons sat beside it. The outcome
// is whether that lesson's mistake came back. Dose 0 is a held-back prompt (only when the holdout also runs).
// Arms are assigned per session and read as assigned, so a prompt with fewer matching lessons than its dose still
// counts under its dose. Wilson 95% intervals treat prompts as independent (sessions cluster them: approximate).
function wilson(k, n) {
  if (n === 0) return null;
  const z = 1.96;
  const p = k / n;
  const den = 1 + (z * z) / n;
  const mid = (p + (z * z) / (2 * n)) / den;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / den;
  return [Math.round(Math.max(0, mid - half) * 1000) / 10, Math.round(Math.min(1, mid + half) * 1000) / 10];
}

// The outcome is matched for each top-lesson unit on its own: the same tag on a later thumbs-down, or 3+ shared words
// within the 7-day window. The "nearest injection" rule used above is skipped here, because a lesson shown again
// lower down on a later prompt would take the match away from the unit, and that only happens at higher doses.
function doseUnitRepeated(injection, downs) {
  return downs.some((down) => {
    if (!(down.at > injection.at) || down.at - injection.at > DOSE_WINDOW_MS) return false;
    if (down.tags.some((tag) => injection.tags.includes(tag))) return true;
    if (down.terms.size === 0) return false;
    const terms = Array.isArray(injection.terms) ? injection.terms : [];
    return terms.filter((t) => down.terms.has(t)).length >= MIN_SHARED_TERMS;
  });
}

// Is arm a's rate below arm b's beyond chance? Normal approximation for a difference of two proportions, using
// both arms' uncertainty (prompts treated as independent: approximate).
function clearlyBelow(a, b) {
  const pa = a.repeats / a.units;
  const pb = b.repeats / b.units;
  const se = Math.sqrt((pa * (1 - pa)) / a.units + (pb * (1 - pb)) / b.units);
  if (se === 0) return pa < pb;
  return pb - pa > 1.96 * se;
}

// One window for tag and word matches, the same length as the lift analysis's repeat window. A unit whose window has
// not closed yet is left out and counted as open, so a newer arm cannot look better just for being newer.
const DOSE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

function lessonDose(injections, downs, { now = Date.now() } = {}) {
  const byDose = new Map();
  let open = 0;
  for (const injection of injections) {
    if (injection.dose == null || injection.rank !== 1) continue;
    if (injection.at + DOSE_WINDOW_MS > now) { open += 1; continue; }
    const arm = byDose.get(injection.dose) || { dose: injection.dose, units: 0, repeats: 0 };
    arm.units += 1;
    if (doseUnitRepeated(injection, downs || [])) arm.repeats += 1;
    byDose.set(injection.dose, arm);
  }
  if (byDose.size === 0) return { arms: [], open, minPerArm: MIN_ARM, bestDose: null, fewestAsGood: null, changePerDoublingPct: null, shape: 'insufficient-data' };
  const arms = [...byDose.values()].sort((a, b) => a.dose - b.dose).map((arm) => ({
    ...arm,
    per100: Math.round((arm.repeats / arm.units) * 1000) / 10,
    ci95: wilson(arm.repeats, arm.units),
    enoughData: arm.units >= MIN_ARM,
  }));
  const ready = arms.filter((arm) => arm.enoughData);
  const out = { arms, open, minPerArm: MIN_ARM, bestDose: null, fewestAsGood: null, changePerDoublingPct: null, shape: 'insufficient-data' };
  const shown = ready.filter((arm) => arm.dose >= 1);
  if (shown.length < 2) return out;
  const best = shown.reduce((a, b) => (b.per100 < a.per100 ? b : a));
  out.bestDose = best.dose;
  // The fewest lessons not clearly worse than the best dose: as good as we can tell, and less to read.
  out.fewestAsGood = shown.find((arm) => !clearlyBelow(best, arm)).dose;
  const first = shown[0];
  const last = shown[shown.length - 1];
  if (best !== first && best !== last && clearlyBelow(best, first) && clearlyBelow(best, last)) out.shape = 'u-shaped';
  else if (clearlyBelow(last, first)) out.shape = 'more-helps';
  else if (clearlyBelow(first, last)) out.shape = 'more-hurts';
  else out.shape = 'flat';
  // Paper's summary number: fit log2(rate) = a + b log2(k) over k >= 1 and report (2^b - 1) x 100. Zero rates have
  // no log, so every shown arm must be above zero; and a power law cannot bend back up, so a U gets no slope.
  if (out.shape !== 'u-shaped' && shown.every((arm) => arm.repeats > 0)) {
    const xs = shown.map((arm) => Math.log2(arm.dose));
    const ys = shown.map((arm) => Math.log2(arm.repeats / arm.units));
    const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
    const my = ys.reduce((a, b) => a + b, 0) / ys.length;
    const sxx = xs.reduce((a, x) => a + (x - mx) ** 2, 0);
    const beta = sxx === 0 ? 0 : xs.reduce((a, x, j) => a + (x - mx) * (ys[j] - my), 0) / sxx;
    out.changePerDoublingPct = Math.round((2 ** beta - 1) * 1000) / 10;
  }
  return out;
}

const DOSE_WORDS = {
  'u-shaped': 'a middle dose works best; more lessons start to interfere',
  'more-helps': 'more lessons beside the top one cut repeats',
  'more-hurts': 'extra lessons make the top lesson work worse',
  flat: 'no clear difference between doses yet',
};

function formatLessonDose(dose) {
  if (!dose) return [];
  if (dose.shape === 'unavailable') return ['  Lesson dose: unavailable (the thumbs-downs could not be read)'];
  const openLine = dose.open > 0 ? [`    ${dose.open} prompt(s) still inside their 7-day window, not counted yet`] : [];
  const arm = (a) => `${a.dose === 0 ? 'none (held)' : a.dose} ${a.repeats}/${a.units} (${a.per100} per 100)`;
  const lines = [`  Lesson dose experiment, top lesson's mistake back within 7 days: ${dose.arms.length ? dose.arms.map(arm).join(', ') : 'no closed prompts yet'}`];
  if (dose.shape === 'insufficient-data') {
    lines.push(`  Lesson dose: not enough data yet (needs ${dose.minPerArm}+ prompts in at least two doses of 1 or more)`, ...openLine);
    return lines;
  }
  const doubling = dose.changePerDoublingPct == null ? '' : `, ${dose.changePerDoublingPct > 0 ? '+' : ''}${dose.changePerDoublingPct}% per doubling`;
  lines.push(`  Lesson dose: ${DOSE_WORDS[dose.shape]}${doubling}. Best ${dose.bestDose}; fewest as good ${dose.fewestAsGood}`, ...openLine);
  return lines;
}

// What a lesson is worth (after Gao & Bi, arXiv 2611.34751: a theory's value is only read against a no-theory
// arm). worthPer100 = repeat misses per 100 without the lesson minus per 100 with it; above zero means showing
// lessons prevented repeats. The 95% interval is a normal approximation for a difference of two proportions,
// treating each logged lesson as independent (arms are assigned per session, so it is too narrow: approximate). Below MIN_ARM rows in either arm it is not
// reported, because a handful of rows says nothing.
const MIN_ARM = 20;
function lessonWorth({ shown, shownRepeats, held, heldRepeats }) {
  const out = { shown, shownRepeatMisses: shownRepeats, held, heldRepeatMisses: heldRepeats, heldRepeatMissesPer100: held ? Math.round((heldRepeats / held) * 1000) / 10 : null, worthPer100: null, ci95: null, enoughData: false };
  if (shown < MIN_ARM || held < MIN_ARM) return out;
  const pShown = shownRepeats / shown;
  const pHeld = heldRepeats / held;
  const diff = pHeld - pShown;
  const se = Math.sqrt((pShown * (1 - pShown)) / shown + (pHeld * (1 - pHeld)) / held);
  const r = (x) => Math.round(x * 1000) / 10;
  return { ...out, worthPer100: r(diff), ci95: [r(diff - 1.96 * se), r(diff + 1.96 * se)], enoughData: true };
}

// Lesson lift against a control (2 Dec 2026, borrowed from arXiv 2611.34751, "What Is a Theory Worth to an LLM
// Solver?"). "Repeat misses per 100" has no baseline: 20 per 100 could be a lesson that halves a 40% repeat rate or one
// that does nothing to a 20% rate. The paper only credits a stated theory when it beats both no theory and an
// irrelevant theory, with a 95% bootstrap interval. The same idea, on logs ThumbGate already writes:
//
//  - A unit is one thumbs-down D with specific tags. Landmark design (Codex review on #5573): exposure is fixed in
//    the first exposureMs after D, and the outcome is counted only after that, so arm membership cannot depend on
//    the outcome. Outcome: a later thumbs-down sharing one of D's specific tags in the windowMs after the landmark.
//  - Arm "relevant": a lesson sharing a specific tag with D was shown in the exposure period. Arm "placebo": only
//    lessons with no shared tag were shown (the paper's IRRELEVANT control: the agent got context, just not about
//    this mistake). Arm "none": no lesson was shown at all.
//  - Lift = repeat rate in the control arm minus repeat rate in the relevant arm, in percentage points. The control
//    is placebo when it has enough units, else none. A positive lift means lessons about the mistake cut repeats.
//  - Left out: a unit whose mistake came back inside the exposure period (counted as early), and a unit whose full
//    window has not passed yet, repeated or not (counted as open). Untagged thumbs-downs are only counted.
//
// This is observational, not a randomized trial: lessons are retrieved because they look relevant, so the arms can
// differ in other ways. Read the verdict as "consistent with", and only when both arms have minPerArm units.
const LIFT_DEFAULTS = { exposureMs: 24 * 60 * 60 * 1000, windowMs: 7 * 24 * 60 * 60 * 1000, minPerArm: 10, resamples: 2000, seed: 20261202, maxTagShare: 0.2 };

// A tag on more than maxTagShare of the tagged thumbs-downs (and on at least 5) names a project or a capture path,
// not a mistake class: with it, every later thumb would count as the same mistake coming back.
function broadTags(thumbs, maxTagShare) {
  const tagged = thumbs.filter((down) => down.tags.length > 0);
  const counts = new Map();
  for (const down of tagged) for (const tag of new Set(down.tags)) counts.set(tag, (counts.get(tag) || 0) + 1);
  return new Set([...counts].filter(([, n]) => n >= 5 && n / tagged.length > maxTagShare).map(([tag]) => tag));
}

// Small seeded generator (mulberry32) so the same logs always give the same interval.
function seededRandom(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function armStats(outcomes) {
  const repeats = outcomes.filter(Boolean).length;
  return { units: outcomes.length, repeats, repeatPct: outcomes.length === 0 ? null : Math.round((repeats / outcomes.length) * 1000) / 10 };
}

// 95% interval of (control rate - treated rate) by resampling each arm with replacement.
function bootstrapDiff(control, treated, resamples, rand) {
  const draw = (arr) => {
    let k = 0;
    for (let i = 0; i < arr.length; i += 1) if (arr[Math.floor(rand() * arr.length)]) k += 1;
    return k / arr.length;
  };
  const diffs = [];
  for (let r = 0; r < resamples; r += 1) diffs.push(draw(control) - draw(treated));
  diffs.sort((a, b) => a - b);
  const at = (q) => diffs[Math.min(diffs.length - 1, Math.max(0, Math.floor(q * diffs.length)))];
  return [at(0.025), at(0.975)];
}

const toPts = (x) => Math.round(x * 1000) / 10;

function computeLessonLift(injections, downs, options = {}) {
  const { exposureMs, windowMs, minPerArm, resamples, seed, maxTagShare } = { ...LIFT_DEFAULTS, ...options };
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const raw = (downs || [])
    .map((down) => ({ at: down.at, tags: specificTags(down.tags) }))
    .filter((down) => Number.isFinite(down.at))
    .sort((a, b) => a.at - b.at);
  const broad = broadTags(raw, maxTagShare);
  const narrow = (tags) => tags.filter((tag) => !broad.has(tag));
  const thumbs = raw.map((down) => ({ at: down.at, tags: narrow(down.tags) }));
  // Held-out rows (THUMBGATE_LESSON_HOLDOUT) were matched but never shown, so they are no exposure here.
  const shown = (injections || [])
    .filter((inj) => !inj.heldOut)
    .map((inj) => ({ at: inj.at, tags: narrow(specificTags(inj.tags)) }))
    .filter((inj) => Number.isFinite(inj.at))
    .sort((a, b) => a.at - b.at);
  const arms = { relevant: [], placebo: [], none: [] };
  let unclassified = 0;
  let open = 0;
  let early = 0;
  thumbs.forEach((down, i) => {
    if (down.tags.length === 0) { unclassified += 1; return; }
    const landmark = down.at + exposureMs;
    if (landmark + windowMs > now) { open += 1; return; }
    const shares = (tags) => tags.some((tag) => down.tags.includes(tag));
    const later = thumbs.slice(i + 1).filter((t) => t.at > down.at && shares(t.tags));
    if (later.some((t) => t.at <= landmark)) { early += 1; return; }
    const repeat = later.some((t) => t.at <= landmark + windowMs);
    const during = shown.filter((inj) => inj.at > down.at && inj.at <= landmark);
    let arm = 'none';
    if (during.some((inj) => shares(inj.tags))) arm = 'relevant';
    else if (during.length > 0) arm = 'placebo';
    arms[arm].push(repeat);
  });
  const result = {
    windowDays: Math.round((windowMs / 86400000) * 10) / 10,
    exposureDays: Math.round((exposureMs / 86400000) * 10) / 10,
    minPerArm,
    arms: { relevant: armStats(arms.relevant), placebo: armStats(arms.placebo), none: armStats(arms.none) },
    unclassified,
    open,
    early,
    broadTags: [...broad].sort(),
    control: null,
    liftPts: null,
    ci95Pts: null,
    verdict: 'insufficient-data',
  };
  let control = null;
  if (arms.placebo.length >= minPerArm) control = 'placebo';
  else if (arms.none.length >= minPerArm) control = 'none';
  if (!control || arms.relevant.length < minPerArm) return result;
  const rate = (arr) => arr.filter(Boolean).length / arr.length;
  const [lo, hi] = bootstrapDiff(arms[control], arms.relevant, resamples, seededRandom(seed));
  result.control = control;
  result.liftPts = toPts(rate(arms[control]) - rate(arms.relevant));
  result.ci95Pts = [toPts(lo), toPts(hi)];
  if (lo > 0) result.verdict = 'helps';
  else if (hi < 0) result.verdict = 'hurts';
  else result.verdict = 'no-detectable-effect';
  return result;
}

const LIFT_WORDS = { helps: 'lessons cut repeats', hurts: 'repeats went UP after lessons', 'no-detectable-effect': 'no clear effect yet' };

function formatLessonLift(lift) {
  if (!lift) return [];
  if (lift.verdict === 'unavailable') return ['  Lesson lift: unavailable (the thumbs-downs could not be read)'];
  const arm = (name, a) => `${name} ${a.repeats}/${a.units}${a.repeatPct == null ? '' : ` (${a.repeatPct}%)`}`;
  const counts = [arm('lesson on it', lift.arms.relevant), arm('only unrelated lessons', lift.arms.placebo), arm('no lesson', lift.arms.none)].join(', ');
  const lines = [`  Same mistake back in the ${lift.windowDays} days after the first ${lift.exposureDays} day(s): ${counts}`];
  if (lift.verdict === 'insufficient-data') {
    lines.push(`  Lesson lift: not enough data yet (needs ${lift.minPerArm} tagged thumbs-downs with a lesson on them and ${lift.minPerArm} without)`);
  } else {
    const sign = (x) => `${x > 0 ? '+' : ''}${x}`;
    const vs = lift.control === 'placebo' ? 'unrelated lessons' : 'no lesson';
    lines.push(`  Lesson lift vs ${vs}: ${sign(lift.liftPts)} points (95% CI ${sign(lift.ci95Pts[0])} to ${sign(lift.ci95Pts[1])}), ${LIFT_WORDS[lift.verdict]}`);
  }
  if (lift.unclassified > 0) lines.push(`    ${lift.unclassified} thumbs-down(s) had no specific tag, so they could not be matched to a mistake class`);
  if (lift.broadTags && lift.broadTags.length > 0) lines.push(`    Ignored as too broad to be one mistake: ${lift.broadTags.join(', ')}`);
  return lines;
}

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

const DEFAULT_WINDOW_MS = 60 * 60 * 1000;

// maxBytes reads only the end of the file (the status line renders often; the audit trail can be large).
function readJsonl(filePath, { maxBytes = 0 } = {}) {
  let text = '';
  try {
    if (maxBytes > 0) {
      const fd = fs.openSync(filePath, 'r');
      try {
        const size = fs.fstatSync(fd).size;
        const start = Math.max(0, size - maxBytes);
        const buf = Buffer.alloc(size - start);
        fs.readSync(fd, buf, 0, buf.length, start);
        text = buf.toString('utf8');
        if (start > 0) text = text.slice(text.indexOf('\n') + 1);
      } finally { fs.closeSync(fd); }
    } else {
      text = fs.readFileSync(filePath, 'utf8');
    }
  } catch { return []; }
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
  // A gate a person bypassed 3+ times, at least half of the times it blocked, goes to review (`thumbgate unblock`,
  // `thumbgate improve`) instead of blocking the same pattern again and again.
  const reviewQueue = gates.filter((g) => g.overridden >= 3 && g.overriddenPct >= 50).map((g) => g.gateId);
  return { blocks, overridden, overriddenPct: rate(overridden, blocks), gates, reviewQueue, verdicts: gateVerdicts(gates) };
}

// Early signal vs real evidence, and a break-even line, for every blocking gate. A gate with fewer than
// minBlocks denials is an early signal and gets no verdict. Past that, a block is worth keeping while it is
// overridden less often than the break-even rate: with a wrongly-allowed mistake costing `falseAllowCost` and a
// wrongly-blocked safe call costing `falseBlockCost`, blocking pays only while the overridden share of blocks
// stays under falseAllowCost / (falseAllowCost + falseBlockCost). At equal costs that is 50%. Report only: this
// never changes what a gate does.
const GATE_VERDICT_DEFAULTS = { minBlocks: 5, falseAllowCost: 1, falseBlockCost: 1 };

function gateVerdicts(gates, options = {}) {
  const { minBlocks, falseAllowCost, falseBlockCost } = { ...GATE_VERDICT_DEFAULTS, ...options };
  const breakEvenPct = Math.round((falseAllowCost / (falseAllowCost + falseBlockCost)) * 1000) / 10;
  return (gates || []).map((g) => {
    let verdict = 'holding';
    if (g.blocks < minBlocks) verdict = 'early-signal';
    else if (g.overriddenPct != null && g.overriddenPct > breakEvenPct) verdict = 'review';
    return { gateId: g.gateId, blocks: g.blocks, overridden: g.overridden, overriddenPct: g.overriddenPct, breakEvenPct, verdict };
  });
}

function buildEffectReport({ feedbackDir, auditLogPath, downs, lessonEffect = null, lessonLift = null, windowMs, now } = {}) {
  const auditPath = auditLogPath || path.join(feedbackDir, 'audit-trail.jsonl');
  const injections = readInjections([feedbackDir]);
  const bySurface = {};
  for (const line of readJsonl(path.join(feedbackDir, 'lesson-injections.jsonl'))) {
    if (line.heldOut === true) continue;
    const surface = line.surface || 'prompt';
    bySurface[surface] = (bySurface[surface] || 0) + 1;
  }
  return {
    lessons: { ...(lessonEffect || computeLessonEffect(injections, downs, { now })), bySurface },
    // No lift and no thumbs supplied means the thumbs could not be read: say so, never "not enough data".
    lift: lessonLift || (Array.isArray(downs) ? computeLessonLift(injections, downs, { now }) : { verdict: 'unavailable' }),
    blocks: computeBlockOverrides(readJsonl(auditPath), { windowMs }),
  };
}

function formatEffectReport(report) {
  const { lessons, blocks } = report;
  const lines = ['ThumbGate effect'];
  lines.push(`  Lessons retrieved: ${lessons.injections}${Object.keys(lessons.bySurface).length ? ` (${Object.entries(lessons.bySurface).map(([k, v]) => `${k} ${v}`).join(', ')})` : ''}`);
  lines.push(`  Same mistake came back after a lesson: ${lessons.repeatMisses}${lessons.repeatMissesPer100 == null ? '' : ` (${lessons.repeatMissesPer100} per 100)`}`);
  if (lessons.holdout) {
    const h = lessons.holdout;
    lines.push(`  Holdout experiment: ${h.shown} shown, ${h.held} held back`);
    lines.push(`  Held back (no-lesson arm): ${h.held}, same mistake came back: ${h.heldRepeatMisses}${h.heldRepeatMissesPer100 == null ? '' : ` (${h.heldRepeatMissesPer100} per 100)`}`);
    lines.push(h.enoughData
      ? `  Lesson worth: ${h.worthPer100} fewer repeats per 100 (95% CI ${h.ci95[0]} to ${h.ci95[1]})`
      : `  Lesson worth: not enough data yet (needs ${MIN_ARM}+ in each arm)`);
  }
  lines.push(...formatLessonDose(lessons.dose));
  lines.push(...formatLessonLift(report.lift));
  lines.push(`  Blocks: ${blocks.blocks}, later overridden (likely false positives): ${blocks.overridden}${blocks.overriddenPct == null ? '' : ` (${blocks.overriddenPct}%)`}`);
  for (const gate of blocks.gates.filter((g) => g.overridden > 0).slice(0, 5)) {
    lines.push(`    ${gate.gateId}: ${gate.overridden}/${gate.blocks} overridden`);
  }
  const verdicts = blocks.verdicts || [];
  for (const v of verdicts.filter((x) => x.verdict === 'review').slice(0, 5)) {
    lines.push(`    Review ${v.gateId}: overridden ${v.overriddenPct}% of ${v.blocks} blocks, above its ${v.breakEvenPct}% break-even. It may cost more than it saves.`);
  }
  const early = verdicts.filter((x) => x.verdict === 'early-signal').length;
  if (early > 0) lines.push(`    ${early} gate${early === 1 ? '' : 's'} with under ${GATE_VERDICT_DEFAULTS.minBlocks} blocks: early signal only, no verdict yet`);
  return lines.join('\n');
}

// Field report, 2 Dec 2026: 25.1 repeat mistakes per 100 lessons shown. A lesson that was shown at least `minShown`
// times and was followed by the same mistake at least `minRate` of those times is not changing behavior: it costs
// context on every match and teaches nothing. Returns those lessons, worst first, plus the repeat rate of the
// remaining shown lessons (a projection: the real number is the rate measured after they stop being shown).
// A lesson is retired when it was shown at least minShown times and either half its showings were followed by the
// same mistake (minRate), or the same mistake followed it minRepeats times or more (field report, 4 Dec 2026: a
// lesson that keeps repeating is not working, whatever its rate). minRepeats: 0 turns the count rule off.
function ineffectiveLessons(injections, downs, { minShown = 3, minRate = 0.5, minRepeats = 3 } = {}) {
  const repeated = repeatedInjections(injections, prepareDowns(downs), { nearestOnly: true });
  const byLesson = new Map();
  let shown = 0;
  let repeats = 0;
  let firstAt = null;
  injections.forEach((injection, i) => {
    if (injection.heldOut) return;
    if (firstAt === null || injection.at < firstAt) firstAt = injection.at;
    shown += 1;
    if (repeated.has(i)) repeats += 1;
    if (!injection.lessonId) return;
    const s = byLesson.get(injection.lessonId) || { lessonId: injection.lessonId, shown: 0, repeats: 0 };
    s.shown += 1;
    if (repeated.has(i)) s.repeats += 1;
    byLesson.set(injection.lessonId, s);
  });
  const ineffective = [...byLesson.values()]
    .filter((s) => s.shown >= minShown && (s.repeats / s.shown >= minRate || (minRepeats > 0 && s.repeats >= minRepeats)))
    .sort((a, b) => b.repeats / b.shown - a.repeats / a.shown || b.shown - a.shown);
  const per100 = (n, d) => (d === 0 ? null : Math.round((n / d) * 1000) / 10);
  const cutShown = ineffective.reduce((n, s) => n + s.shown, 0);
  const cutRepeats = ineffective.reduce((n, s) => n + s.repeats, 0);
  // Every shown lesson with its own repeat rate, worst first (field report, 7 Dec 2026: "repeat-miss rate per rule").
  const rules = [...byLesson.values()]
    .map((s) => ({ ...s, per100: per100(s.repeats, s.shown) }))
    .sort((a, b) => b.repeats / b.shown - a.repeats / a.shown || b.shown - a.shown);
  return {
    lessons: byLesson.size,
    rules,
    shownIds: new Set(byLesson.keys()),
    firstInjectionAt: firstAt,
    ineffective,
    before: { shown, repeats, per100: per100(repeats, shown) },
    withoutIneffective: { shown: shown - cutShown, repeats: repeats - cutRepeats, per100: per100(repeats - cutRepeats, shown - cutShown) },
  };
}

// Lessons that never fire: negative-signal lessons older than `days` that were not shown once while the injection
// log itself covers at least `days` (a log younger than that cannot say a lesson is dead). `lessons` are memory-log
// rows; `effect` is the result of ineffectiveLessons. Returns [{ id, ageDays }], oldest first.
function deadLessons(lessons, effect, { now = Date.now(), days = 30, isNegative = (l) => /^(negative|down|thumbs?[_-]?down)$/i.test(String(l.signal || l.feedback || '')) } = {}) {
  if (!effect || effect.firstInjectionAt == null) return [];
  const cutoff = now - days * 86400000;
  if (effect.firstInjectionAt > cutoff) return [];
  const out = [];
  for (const lesson of lessons || []) {
    if (!lesson || !lesson.id || !isNegative(lesson)) continue;
    const at = Date.parse(lesson.timestamp || lesson.createdAt || '');
    if (!Number.isFinite(at) || at > cutoff || effect.shownIds.has(String(lesson.id))) continue;
    out.push({ id: String(lesson.id), ageDays: Math.floor((now - at) / 86400000) });
  }
  return out.sort((a, b) => b.ageDays - a.ageDays);
}

// Field report, 2 Dec 2026: an agent counted 500 "blocks" for one gate by counting the gate's name in injected lesson
// text; the tool results showed 32 real refusals. Mentions are not refusals. This counts decisions from the
// decision log (audit-trail.jsonl). A `deny` row is written before the enforcement posture runs, and warn-by-default
// (or simulation) turns most denials into warnings, so a `deny` counts as a refusal only when `keepsDeny(gateId)`
// says the posture keeps it (Codex on #5636); the rest count as warnings. `warn` is a note on a call that ran.
// Overrides and allows are not counted. `sessionId` narrows it to one session.
function decisionCounts(rows, { since = 0, sessionId = '', keepsDeny = () => true } = {}) {
  const byGate = new Map();
  let refused = 0;
  let warned = 0;
  for (const row of rows || []) {
    if (!row || !['deny', 'warn', 'refused'].includes(row.decision)) continue;
    const at = Date.parse(row.timestamp || '');
    if (!Number.isFinite(at) || at < since) continue;
    if (sessionId && row.sessionId !== sessionId) continue;
    // A baseline 'deny' is only a stage; a call that was really refused gets its own 'refused' row. Other readers
    // of the log ignore that value, so nothing counts one refusal twice.
    const baseline = row.source === 'security-baseline';
    if (baseline && row.decision === 'deny') continue;
    const refusal = baseline && row.decision === 'refused';
    if (row.decision === 'refused' && !refusal) continue;
    const id = row.gateId || 'unnamed';
    const entry = byGate.get(id) || { gateId: id, refused: 0, warned: 0 };
    if (refusal || (row.decision === 'deny' && keepsDeny(id))) { entry.refused += 1; refused += 1; } else { entry.warned += 1; warned += 1; }
    byGate.set(id, entry);
  }
  const gates = [...byGate.values()].sort((a, b) => b.refused - a.refused || b.warned - a.warned || a.gateId.localeCompare(b.gateId));
  return { refused, warned, gates };
}

// Whether the current enforcement posture keeps a gate's denial (scripts/gates-engine.js applyEnforcementPosture):
// default hard blocks always; every gate under strict/live mode; nothing else.
function postureKeepsDeny(env = process.env) {
  let engine = null;
  try { engine = require('./gates-engine'); } catch { return () => true; }
  const mode = engine.resolveGovernanceMode(env);
  return (gateId) => engine.isDefaultHardBlock({ gate: gateId }) || mode === 'live';
}

const DECISION_LOG_MAX_BYTES = 64 * 1024 * 1024;

function readDecisions(feedbackDir, { hours = 24, sessionId = '', now = Date.now(), keepsDeny = postureKeepsDeny() } = {}) {
  if (!feedbackDir) return null;
  const file = path.join(feedbackDir, 'audit-trail.jsonl');
  if (!fs.existsSync(file)) return null;
  // Read the whole log up to 64 MB; past that, say the count covers only the newest 64 MB instead of passing a
  // partial count off as complete (Codex on #5636).
  let truncated = false;
  try { truncated = fs.statSync(file).size > DECISION_LOG_MAX_BYTES; } catch { /* unreadable: counts stay 0 */ }
  const rows = readJsonl(file, { maxBytes: DECISION_LOG_MAX_BYTES });
  const counts = decisionCounts(rows, { since: sessionId ? 0 : now - hours * 3600 * 1000, sessionId, keepsDeny });
  return { hours: sessionId ? null : hours, sessionId: sessionId || null, truncated, ...counts };
}

function formatDecisions(d) {
  if (!d) return [];
  const scope = d.sessionId ? `session ${d.sessionId}` : `last ${d.hours} h`;
  const list = (key) => d.gates.filter((g) => g[key] > 0).slice(0, 8).map((g) => `${g.gateId} ${g[key]}`).join(', ');
  const out = [`Decisions (${scope}, from the decision log):`];
  out.push(`  Refused (the tool call did not run): ${d.refused}${d.refused ? ` (${list('refused')})` : ''}`);
  out.push(`  Warned (the call ran with a note): ${d.warned}${d.warned ? ` (${list('warned')})` : ''}`);
  if (d.truncated) out.push('  Only the newest 64 MB of the decision log were read; older decisions are not counted.');
  out.push('  A gate name inside a lesson or warning text is a mention, not a refusal; only "Refused" counts refusals.');
  return out;
}

// Correction receipts (7 Dec 2026, from Anthropic's agent-autonomy and disempowerment research): a thumbs-down is the
// person correcting the agent, and a thumbs-up only measures the moment. For each correction in the window, did it
// stick? A correction "came back" when a later thumbs-down, more than a minute after it (a double press is one
// thumb), names the same mistake: a shared specific tag, or MIN_SHARED_TERMS shared words. "No repeat yet" means a
// lesson for it was shown again and no later thumbs-down matched; it is a log observation, not proof the mistake
// stopped. A correction with no specific tag and too few words cannot be matched at all, and is counted as such.
const RECEIPT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const SAME_THUMB_MS = 60 * 1000;

function mistakeProfile(tags, terms) {
  return { tags: specificTags(tags), terms: [...new Set((terms || []).map((t) => String(t).toLowerCase()))] };
}

function sharesMistake(a, b) {
  if (a.tags.some((tag) => b.tags.includes(tag))) return true;
  const other = new Set(b.terms);
  let shared = 0;
  for (const term of a.terms) if (other.has(term) && (shared += 1) >= MIN_SHARED_TERMS) return true;
  return false;
}

function buildCorrectionReceipts({ downs, injections = [], now = Date.now(), windowMs = RECEIPT_WINDOW_MS, limit = 20 } = {}) {
  // No thumbs supplied means they could not be read: say so instead of reporting zero corrections.
  if (!Array.isArray(downs)) return { available: false, windowDays: Math.round(windowMs / 86400000), totals: null, receipts: [] };
  const { redactSecrets } = require('./secret-redaction');
  const all = downs
    .filter((d) => d && Number.isFinite(d.at))
    .map((d) => ({ at: d.at, text: String(d.text || ''), ...mistakeProfile(d.tags, [...textTerms(d.text)]) }))
    .sort((a, b) => a.at - b.at);
  const shownRows = injections.filter((inj) => !inj.heldOut).map((inj) => ({ at: inj.at, ...mistakeProfile(inj.tags, inj.terms) }));
  const receipts = [];
  all.forEach((down, i) => {
    if (down.at < now - windowMs || down.at > now) return;
    const later = all.slice(i + 1).filter((o) => o.at <= now && o.at - down.at > SAME_THUMB_MS && sharesMistake(down, o));
    const shown = shownRows.filter((inj) => inj.at > down.at && inj.at <= now && sharesMistake(down, inj));
    const matchable = down.tags.length > 0 || down.terms.length >= MIN_SHARED_TERMS;
    const status = !matchable ? 'untracked' : later.length ? 'came-back' : shown.length ? 'no-repeat-yet' : 'not-shown-yet';
    const clean = redactSecrets(down.text).replace(/\s+/g, ' ').trim();
    receipts.push({
      at: new Date(down.at).toISOString(),
      text: clean.length > 100 ? `${clean.slice(0, 99)}…` : clean,
      tags: down.tags,
      status,
      lessonShownSince: shown.length,
      repeatsSince: later.length,
      lastRepeatAt: later.length ? new Date(later[later.length - 1].at).toISOString() : null,
    });
  });
  const count = (status) => receipts.filter((r) => r.status === status).length;
  const totals = {
    corrections: receipts.length,
    cameBack: count('came-back'),
    noRepeatYet: count('no-repeat-yet'),
    notShownYet: count('not-shown-yet'),
    untracked: count('untracked'),
  };
  // Fix the most common mode first, not the most recent case: rank by repeats, ties go to the newest.
  const top = receipts.filter((r) => r.status === 'came-back').sort((a, b) => b.repeatsSince - a.repeatsSince || b.at.localeCompare(a.at))[0];
  const fixFirst = top ? { text: top.text, tags: top.tags, repeatsSince: top.repeatsSince, lastRepeatAt: top.lastRepeatAt } : null;
  return { available: true, windowDays: Math.round(windowMs / 86400000), totals, fixFirst, receipts: receipts.reverse().slice(0, limit) };
}

function formatCorrectionReceipts(report) {
  const lines = [`ThumbGate correction receipts, last ${report.windowDays} days`];
  if (!report.available) {
    lines.push('  Your thumbs could not be read here, so no receipts can be built.');
    return lines.join('\n');
  }
  const t = report.totals;
  if (!t.corrections) {
    lines.push('  No thumbs-down corrections in this window.');
    return lines.join('\n');
  }
  lines.push(`  ${t.corrections} corrections: ${t.cameBack} came back, ${t.noRepeatYet} no repeat yet, ${t.notShownYet} not shown again yet, ${t.untracked} could not be matched`);
  if (report.fixFirst) lines.push(`  Fix first: ${report.fixFirst.text ? `"${report.fixFirst.text}"` : report.fixFirst.tags.join(', ')} came back x${report.fixFirst.repeatsSince} (most repeats, not most recent)`);
  const label = { 'came-back': 'came back', 'no-repeat-yet': 'no repeat yet', 'not-shown-yet': 'not shown again yet', untracked: 'cannot be matched' };
  for (const r of report.receipts) {
    const detail = r.status === 'came-back' ? ` x${r.repeatsSince}, last ${r.lastRepeatAt.slice(0, 10)}` : r.lessonShownSince ? `, lesson shown ${r.lessonShownSince}x since` : '';
    lines.push(`    ${r.at.slice(0, 16).replace('T', ' ')} UTC  ${label[r.status]}${detail}${r.text ? `  "${r.text}"` : ''}`);
  }
  lines.push('  "No repeat yet" means the lesson was shown again and no later thumbs-down named the same mistake. It is not proof the mistake stopped. Matching uses shared tags or words, so some repeats are missed.');
  return lines.join('\n');
}

module.exports = {
  buildCorrectionReceipts, formatCorrectionReceipts, RECEIPT_WINDOW_MS,
  ineffectiveLessons, deadLessons, decisionCounts, readDecisions, formatDecisions,
  INJECTION_LOG, GENERIC_TAGS, MIN_ARM, TEXT_STOP, specificTags, textTerms, readInjections, computeLessonEffect, lessonWorth,
  computeBlockOverrides, gateVerdicts, GATE_VERDICT_DEFAULTS, buildEffectReport, formatEffectReport, DEFAULT_WINDOW_MS, readJsonl,
  computeLessonLift, formatLessonLift, LIFT_DEFAULTS, lessonDose, formatLessonDose,
};
