'use strict';

/**
 * metric-grounding-auditor.js: every number a reply reports must appear in real tool output.
 *
 * Idea borrowed from Google Research's Model Specializer (Dec 2026, "Beyond the bottleneck"): an
 * independent Auditor cross-references each claimed metric against sandbox execution receipts and
 * vetoes any metric it cannot ground in actual code output, because a lone agent will otherwise
 * report gains it never measured ("self-evaluation bias"). ThumbGate applies the same check to the
 * coding agent's own completion report: "165 passed, 0 failed", "98% coverage", "head 80e57af"
 * must each be found in a tool result from this session's recent transcript.
 *
 * Deterministic, no model in the loop. hook-stop-anti-claim.js turns ungrounded claims into a
 * reminder (default) or a Stop block (THUMBGATE_STRICT_ENFORCEMENT=1).
 * THUMBGATE_METRIC_GROUNDING=off turns it off.
 */

const fs = require('node:fs');

const DEFAULT_TAIL_BYTES = 1024 * 1024;
const MAX_CLAIMS = 20;
const MEASURE_WORDS = 'coverage|accuracy|recall|precision|pass(?:\\s|-)?rate|hit(?:\\s|-)?rate|success(?:\\s|-)?rate|f1|macro-?f1|faster|slower|reduction|improvement|fewer|smaller|cache(?:\\s|-)?hit';

const CLAIM_PATTERNS = [
  // "165 passed", "3 tests failed", "0 failures"
  // (followed by punctuation, end, or and/in/of/with, so prose like "2 failed fixes" is not a metric)
  { kind: 'count', re: /\b(\d[\d,]*)\s+(?:tests?\s+|checks?\s+)?(pass(?:ed|ing)?|fail(?:ed|ing|ures?)?)\b(?=\s*(?:[,.;:()\]|*`]|$)|\s+(?:and|in|of|with|on)\b)/gim, num: 1, word: 2 },
  // node --test summary style: "pass 165", "fail 0", "tests 165"
  { kind: 'count', re: /\b(pass|fail|tests)\s*[:=]?\s+(\d[\d,]*)\b(?!\s*(?:tests?\s+)?(?:pass|fail))/gi, num: 2, word: 1 },
  // "65/65 tests", "28/28 passed"
  { kind: 'ratio', re: /\b(\d[\d,]*)\s*\/\s*(\d[\d,]*)\s+(?:tests?|checks?|cases?|pass(?:ed|ing)?)\b/gi },
  // "98% coverage", "coverage of 98%"
  { kind: 'percent', re: new RegExp(`\\b(\\d+(?:\\.\\d+)?)\\s?%\\s+(?:[a-z-]+\\s+){0,2}?(?:${MEASURE_WORDS})\\b`, 'gi'), num: 1 },
  { kind: 'percent', re: new RegExp(`\\b(?:${MEASURE_WORDS})\\b\\s*(?:of|is|was|at|to|:|=)?\\s*(\\d+(?:\\.\\d+)?)\\s?%`, 'gi'), num: 1 },
  // "head commit SHA `80e57afb4`", "merge commit 1a2b3c4"
  { kind: 'sha', re: /\b(?:sha|commit|head)\b[^\n`]{0,24}`?([0-9a-f]{7,40})\b/gi, num: 1 },
];

const digits = (s) => String(s).replace(/,/g, '');
const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const stem = (word) => {
  const w = String(word).toLowerCase();
  if (w.startsWith('pass')) return 'pass';
  if (w.startsWith('fail')) return 'fail';
  return 'tests';
};

function enabled(env = process.env) {
  return !['off', '0', 'false', 'no'].includes(String(env.THUMBGATE_METRIC_GROUNDING || '').trim().toLowerCase());
}

/** Numeric metric claims in reply text, deduplicated, capped at MAX_CLAIMS. */
function extractMetricClaims(text) {
  const clean = String(text || '').replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, ' ');
  const out = new Map();
  for (const p of CLAIM_PATTERNS) {
    const re = new RegExp(p.re.source, p.re.flags);
    let m;
    while ((m = re.exec(clean)) !== null && out.size < MAX_CLAIMS) {
      let claim;
      if (p.kind === 'count') claim = { kind: 'count', value: digits(m[p.num]), stem: stem(m[p.word]) };
      else if (p.kind === 'ratio') claim = { kind: 'ratio', value: `${digits(m[1])}/${digits(m[2])}`, a: digits(m[1]), b: digits(m[2]) };
      else if (p.kind === 'percent') claim = { kind: 'percent', value: m[p.num] };
      else claim = { kind: 'sha', value: m[p.num].toLowerCase() };
      claim.text = m[0].trim().slice(0, 80);
      const key = `${claim.kind}:${claim.stem || ''}:${claim.value}`;
      if (!out.has(key)) out.set(key, claim);
    }
  }
  return [...out.values()];
}

function countGrounded(n, kw, evidence) {
  const word = kw === 'tests' ? 'tests?' : `${kw}\\w*`;
  const num = escapeRe(n).split('').join(',?'); // evidence may print 1,325 or 1325
  if (new RegExp(`(?:\\b${num}\\s+(?:tests?\\s+|checks?\\s+)?${word}\\b|\\b${word}\\s*[:=]?\\s*${num}\\b)`, 'i').test(evidence)) return true;
  // A count of rows in a check table (`gh pr checks`: "name<TAB>pass<TAB>...") is grounded by counting them.
  if (kw === 'tests') return false;
  const rows = evidence.split('\n').filter((line) => new RegExp(`\\t${kw}\\w*(?:\\t|$)`, 'i').test(line)).length;
  return rows > 0 && rows === Number(n);
}

/** True when the claim's number appears in the evidence in the same role (count, ratio, percent, sha). */
function isGrounded(claim, evidence) {
  const ev = String(evidence || '');
  if (!ev) return false;
  if (claim.kind === 'count') return countGrounded(claim.value, claim.stem, ev);
  if (claim.kind === 'ratio') {
    if (new RegExp(`\\b${escapeRe(claim.a)}\\s*/\\s*${escapeRe(claim.b)}\\b`).test(ev)) return true;
    return countGrounded(claim.a, 'pass', ev) && countGrounded(claim.b, 'tests', ev);
  }
  if (claim.kind === 'percent') return new RegExp(`(?:^|[^\\d.])${escapeRe(claim.value)}\\s?%`).test(ev);
  return ev.toLowerCase().includes(claim.value);
}

/** { claims, grounded, ungrounded } for a reply against tool-output evidence. */
function auditMetricGrounding({ text, evidence } = {}) {
  const claims = extractMetricClaims(text);
  const ungrounded = claims.filter((c) => !isGrounded(c, evidence));
  return { claims, grounded: claims.filter((c) => !ungrounded.includes(c)), ungrounded };
}

function toolResultText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((b) => (b && typeof b.text === 'string' ? b.text : (b && typeof b.content === 'string' ? b.content : ''))).join('\n');
}

/** Tool outputs (tool_result blocks and toolUseResult stdout/stderr) in the transcript tail. Never throws. */
function readTranscriptEvidence(transcriptPath, maxBytes = DEFAULT_TAIL_BYTES) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return '';
  let raw = '';
  try {
    const size = fs.statSync(transcriptPath).size;
    const fd = fs.openSync(transcriptPath, 'r');
    try {
      const start = Math.max(0, size - maxBytes);
      const buf = Buffer.alloc(size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      raw = buf.toString('utf8');
    } finally { fs.closeSync(fd); }
  } catch { return ''; }
  const parts = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    const r = entry && entry.toolUseResult;
    if (r && typeof r === 'object') parts.push(String(r.stdout || ''), String(r.stderr || ''));
    else if (typeof r === 'string') parts.push(r);
    const content = entry && entry.message && entry.message.content;
    for (const block of Array.isArray(content) ? content : []) {
      if (block && block.type === 'tool_result') parts.push(toolResultText(block.content));
    }
  }
  return parts.filter(Boolean).join('\n');
}

/** Reminder text for ungrounded claims, or '' when every claim is grounded. */
function formatGroundingReminder(ungrounded) {
  if (!ungrounded || ungrounded.length === 0) return '';
  const list = ungrounded.slice(0, 5).map((c) => `"${c.text}"`).join(', ');
  return [
    `⚠️ ThumbGate metric auditor: ${ungrounded.length} number(s) in the reply do not appear in any tool output this session: ${list}.`,
    '   Re-run the command and quote its output, or remove the number. A metric with no receipt is not evidence.',
  ].join('\n');
}

module.exports = {
  enabled,
  extractMetricClaims,
  isGrounded,
  auditMetricGrounding,
  readTranscriptEvidence,
  formatGroundingReminder,
};
