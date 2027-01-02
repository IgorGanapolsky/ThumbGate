#!/usr/bin/env node
'use strict';

const crypto = require('node:crypto');
const fs = require('fs');
const path = require('path');
const { resolveFeedbackDir } = require('./feedback-paths');
const { ensureDir } = require('./fs-utils');

const NEG = new Set(['negative', 'negative_strong', 'down', 'thumbs_down']);
const POS = new Set(['positive', 'positive_strong', 'up', 'thumbs_up']);

/** Minimum cluster size to generate a skill */
const MIN_CLUSTER_SIZE = 3;

/** Minimum tag overlap to consider two entries related */
const MIN_TAG_OVERLAP = 2;

/** Progressive-disclosure byte budget for generated SKILL.md files */
const MAX_SKILL_BYTES = 16384;

const PREFERENCE_KIND_RE = /\b(guardrail|policy|approval|never|verify|verification|test|deploy|production|security|review|branch|commit|secret|compliance|audit|workflow)\b/gi;
const CAPABILITY_KIND_RE = /\b(workaround|parser|syntax|flag|timeout|retry|truncat|escape|format|cli|regex|encoding|hallucinat|fallback)\b/gi;
const SKILL_SECRET_PATTERNS = [
  ['github_token', /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b/],
  ['stripe_live_key', /\bsk_live_[A-Za-z0-9]{20,}\b/],
  ['slack_token', /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/],
  ['google_api_key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['private_key', /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/],
];

// ---------------------------------------------------------------------------
// Directory discovery (mirrors feedback-loop.js)
// ---------------------------------------------------------------------------

/**
 * Discover the feedback directory using the standard ThumbGate resolution order:
 *   1. THUMBGATE_FEEDBACK_DIR env var
 *   2. .thumbgate/ in cwd
 *   3. .claude/memory/feedback/ in cwd
 *   4. ~/.thumbgate/projects/<cwd-basename>/
 * @returns {string} Resolved feedback directory path
 */
function discoverFeedbackDir() {
  return resolveFeedbackDir();
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Ensure a directory exists, creating it recursively if needed.
 * @param {string} dirPath
 */

/**
 * Append a JSON record as a single line to a JSONL file.
 * @param {string} filePath
 * @param {object} record
 */
function appendJSONL(filePath, record) {
  ensureDir(path.dirname(filePath));
  fs.appendFileSync(filePath, `${JSON.stringify(record)}\n`);
}

/**
 * Parse a JSONL feedback file into an array of entries.
 * @param {string} filePath
 * @returns {object[]}
 */
function parseFeedbackFile(filePath) {
  if (!fs.existsSync(filePath)) return [];
  const entries = [];
  for (const line of fs.readFileSync(filePath, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try { entries.push(JSON.parse(trimmed)); } catch { /* skip malformed */ }
  }
  return entries;
}

/**
 * Classify a feedback entry signal as positive, negative, or null.
 * @param {object} entry
 * @returns {'positive'|'negative'|null}
 */
function classifySignal(entry) {
  const sig = (entry.signal || entry.feedback || '').toLowerCase();
  if (NEG.has(sig)) return 'negative';
  if (POS.has(sig)) return 'positive';
  return null;
}

/**
 * Extract tags from a feedback entry, including richContext.domain.
 * @param {object} entry
 * @returns {string[]}
 */
function extractTags(entry) {
  const tags = new Set();
  if (Array.isArray(entry.tags)) {
    for (const t of entry.tags) {
      if (t && typeof t === 'string') tags.add(t.toLowerCase());
    }
  }
  if (entry.richContext && entry.richContext.domain) {
    tags.add(entry.richContext.domain.toLowerCase());
  }
  if (entry.task_category) {
    tags.add(entry.task_category.toLowerCase());
  }
  if (entry.category) {
    tags.add(entry.category.toLowerCase());
  }
  return [...tags];
}

/**
 * Count overlapping elements between two string arrays.
 * @param {string[]} a
 * @param {string[]} b
 * @returns {number}
 */
function tagOverlap(a, b) {
  const setB = new Set(b);
  let count = 0;
  for (const t of a) {
    if (setB.has(t)) count++;
  }
  return count;
}

/**
 * Slugify a string for use as a filename.
 * @param {string} str
 * @returns {string}
 */
function slugify(str) {
  return str
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60);
}

// ---------------------------------------------------------------------------
// Clustering
// ---------------------------------------------------------------------------

/**
 * Cluster negative feedback entries by tag overlap (>= minOverlap shared tags).
 * Uses a single-pass union approach: each entry joins the first cluster
 * it overlaps with, or starts a new one.
 *
 * @param {object[]} negEntries - Negative feedback entries (already classified)
 * @param {number} [minOverlap=2] - Minimum shared tags to merge into a cluster
 * @returns {Map<string, {tags: string[], entries: object[]}>}
 */
function clusterByTags(negEntries, minOverlap) {
  if (minOverlap === undefined) minOverlap = MIN_TAG_OVERLAP;

  /** @type {Array<{tags: Set<string>, entries: object[]}>} */
  const clusters = [];

  for (const entry of negEntries) {
    const entryTags = extractTags(entry);
    if (entryTags.length === 0) continue;

    let merged = false;
    for (const cluster of clusters) {
      const clusterTagsArr = [...cluster.tags];
      if (tagOverlap(entryTags, clusterTagsArr) >= minOverlap) {
        cluster.entries.push(entry);
        for (const t of entryTags) cluster.tags.add(t);
        merged = true;
        break;
      }
    }

    if (!merged) {
      clusters.push({ tags: new Set(entryTags), entries: [entry] });
    }
  }

  // Convert to a map keyed by sorted tag string
  const result = new Map();
  for (const cluster of clusters) {
    const key = [...cluster.tags].sort().join(', ');
    result.set(key, {
      tags: [...cluster.tags].sort(),
      entries: cluster.entries,
    });
  }
  return result;
}

// ---------------------------------------------------------------------------
// Skill generation
// ---------------------------------------------------------------------------

/**
 * Build DO rules from positive feedback entries whose tags overlap with the cluster.
 * @param {object[]} posEntries - All positive feedback entries
 * @param {string[]} clusterTags - Tags from the negative cluster
 * @returns {string[]}
 */
function buildDoRules(posEntries, clusterTags) {
  const rules = [];
  const seen = new Set();

  for (const entry of posEntries) {
    const entryTags = extractTags(entry);
    if (tagOverlap(entryTags, clusterTags) < 1) continue;

    const text = entry.whatWorked || entry.context || '';
    if (!text || text.length < 10) continue;

    const normalized = generalizeIncidentalDetails(text).slice(0, 120).toLowerCase().trim();
    if (seen.has(normalized)) continue;
    seen.add(normalized);

    rules.push(generalizeIncidentalDetails(text).slice(0, 200));
  }
  return rules;
}

/**
 * Build INSTEAD rules from the negative entries in a cluster.
 * @param {object[]} negEntries - Negative entries from the cluster
 * @returns {string[]}
 */
function buildInsteadRules(negEntries) {
  const rules = [];
  const seen = new Set();

  for (const entry of negEntries) {
    const text = entry.whatWentWrong || entry.whatToChange || entry.context || '';
    if (!text || text.length < 10) continue;

    const normalized = generalizeIncidentalDetails(text).slice(0, 120).toLowerCase().trim();
    if (seen.has(normalized)) continue;
    seen.add(normalized);

    rules.push(generalizeIncidentalDetails(text).slice(0, 200));
  }
  return rules;
}

/**
 * Replace incidental details (hashes, UUIDs, timestamps, file sizes, line
 * numbers, PIDs, ports) with placeholders. FrontierMemory 1.0 (Letta
 * Research, Oct 2026) found that memories keyed to incidental details such
 * as a file's size never triggered on new tasks, while general rules did.
 * @param {string} text
 * @returns {string}
 */
function generalizeIncidentalDetails(text) {
  if (!text) return '';
  return String(text)
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<id>')
    .replace(/\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z?)?\b/g, '<date>')
    .replace(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,64}\b/gi, '<hash>')
    .replace(/\b\d+(?:\.\d+)?\s?(?:bytes|[KMGT]i?B|B)\b/g, '<size>')
    .replace(/\b(line|pid|port)\s*#?\s*\d+\b/gi, '$1 <n>')
    .replace(/(\.[a-z]{1,5}):\d+(?::\d+)?\b/gi, '$1:<line>');
}

/**
 * Build a skill description in imperative "Use when ..." form. FrontierMemory
 * 1.0 found task agents loaded skills whose description said when to use
 * them, and skipped generic ones like "Prevention rules for X domain".
 * @param {string[]} tags
 * @param {number} count
 * @returns {string}
 */
function buildSkillDescription(tags, count) {
  const list = (tags || []).filter(Boolean);
  const subject = list.length === 0
    ? 'any task'
    : list.length === 1
      ? `a task involving ${list[0]}`
      : `a task involving ${list.slice(0, -1).join(', ')} or ${list[list.length - 1]}`;
  return `Use when starting ${subject}, before acting. Applies ${count} past correction${count === 1 ? '' : 's'} so the same mistake is not repeated.`;
}

/**
 * Serialize a frontmatter value as a YAML scalar. Plain when safe, else a
 * JSON (double-quoted YAML) string, so tags with ": " or "#" cannot break it.
 * @param {string} value
 * @returns {string}
 */
function yamlScalar(value) {
  const text = String(value);
  return /: |\s#|^[\s'"&*!|>%@`#,[\]{}?-]|\s$/.test(text) ? JSON.stringify(text) : text;
}

function extractSourceCaseIds(entries = []) {
  const ids = [];
  const seen = new Set();
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const rawId = entry.id || entry.caseId || entry.feedbackId;
    let id = rawId ? String(rawId).trim().replace(/[^A-Za-z0-9._-]/g, '').slice(0, 64) : '';
    if (!id) {
      const fingerprint = JSON.stringify([
        entry.timestamp || '',
        entry.signal || entry.feedback || '',
        entry.context || '',
        entry.whatWentWrong || '',
        entry.whatToChange || '',
      ]);
      id = `case_${crypto.createHash('sha256').update(fingerprint).digest('hex').slice(0, 12)}`;
    }
    if (!seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

function classifySkillKind(cluster = {}) {
  const parts = [
    ...(Array.isArray(cluster.tags) ? cluster.tags : []),
    ...(Array.isArray(cluster.doRules) ? cluster.doRules : []),
    ...(Array.isArray(cluster.insteadRules) ? cluster.insteadRules : []),
  ];
  for (const e of cluster.entries || []) {
    if (!e || typeof e !== 'object') continue;
    if (e.context) parts.push(String(e.context));
    if (e.whatWentWrong) parts.push(String(e.whatWentWrong));
    if (e.whatToChange) parts.push(String(e.whatToChange));
  }
  const corpus = parts.join(' ');
  const prefHits = (corpus.match(PREFERENCE_KIND_RE) || []).length;
  const capHits = (corpus.match(CAPABILITY_KIND_RE) || []).length;
  return capHits > prefHits && capHits >= 2 ? 'capability' : 'preference';
}

function evaluateSkillCandidate({
  skillName,
  skillContent,
  evidenceCount,
  minOccurrences = MIN_CLUSTER_SIZE,
  sourceCaseIds = [],
  maxBytes = MAX_SKILL_BYTES,
} = {}) {
  const failures = [];
  const text = String(skillContent || '');
  const hasFrontmatter = text.startsWith('---\n') && text.indexOf('\n---', 4) !== -1;
  if (!hasFrontmatter) {
    failures.push('missing_yaml_frontmatter');
  } else {
    const fm = text.slice(4, text.indexOf('\n---', 4));
    for (const key of ['name:', 'description:', 'skill_kind:', 'source_case_ids:']) {
      if (!fm.includes(key)) failures.push(`missing_frontmatter_${key.slice(0, -1)}`);
    }
  }
  if (!skillName || typeof skillName !== 'string') failures.push('missing_skill_name');
  if (Number(evidenceCount || 0) < Number(minOccurrences || MIN_CLUSTER_SIZE)) {
    failures.push('below_min_occurrences');
  }
  if (!Array.isArray(sourceCaseIds) || sourceCaseIds.length === 0) {
    failures.push('missing_source_case_ids');
  }
  const byteLength = Buffer.byteLength(text, 'utf8');
  if (byteLength > maxBytes) {
    failures.push(`exceeds_max_bytes:${byteLength}>${maxBytes}`);
  }
  for (const [label, pattern] of SKILL_SECRET_PATTERNS) {
    if (pattern.test(text)) failures.push(`secret_match:${label}`);
  }
  return { passed: failures.length === 0, failures, byteLength };
}

function recordGepEvolution(feedbackDir, { minOccurrences, maxBytes, capsule, event }) {
  const gepDir = path.join(feedbackDir, 'gep');
  ensureDir(gepDir);
  const genesPath = path.join(gepDir, 'genes.json');
  const capsulesPath = path.join(gepDir, 'capsules.json');
  const eventsPath = path.join(gepDir, 'events.jsonl');

  if (!fs.existsSync(genesPath)) {
    fs.writeFileSync(genesPath, `${JSON.stringify({
      schema: 'gep.genes/1',
      minOccurrences,
      maxSkillBytes: maxBytes,
      requireSourceCaseIds: true,
      blockOnSecretMatch: true,
    }, null, 2)}\n`, 'utf8');
  }

  if (capsule) {
    let doc = { schema: 'gep.capsules/1', updatedAt: '', capsules: {} };
    if (fs.existsSync(capsulesPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(capsulesPath, 'utf8'));
        if (parsed && typeof parsed === 'object' && parsed.capsules) doc = parsed;
      } catch { /* re-init corrupt capsules file */ }
    }
    doc.updatedAt = new Date().toISOString();
    doc.capsules[capsule.skillName] = capsule;
    fs.writeFileSync(capsulesPath, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
  }

  if (event) {
    appendJSONL(eventsPath, { ...event, timestamp: event.timestamp || new Date().toISOString() });
  }
}

/**
 * Generate a SKILL.md string from a single cluster.
 *
 * @param {{tags: string[], entries: object[], doRules: string[], insteadRules: string[], approvalRate: string}} cluster
 * @returns {string}
 */
function generateSkillFromCluster(cluster) {
  const { tags, entries, approvalRate } = cluster;
  const doRules = cluster.doRules || (cluster.positiveEntries ? buildDoRules(cluster.positiveEntries, tags) : []);
  const insteadRules = cluster.insteadRules || buildInsteadRules(entries);
  const name = tags.slice(0, 3).join('-') || 'unnamed';
  const description = buildSkillDescription(tags, entries.length);
  const skillKind = cluster.skillKind || classifySkillKind({ tags, entries, doRules, insteadRules });
  const sourceCaseIds = cluster.sourceCaseIds || extractSourceCaseIds(entries);
  const triggers = tags.map(t => `- Task involves \`${t}\``).join('\n');

  const lines = [];

  // Frontmatter
  lines.push('---');
  lines.push(`name: ${name}`);
  lines.push(`description: ${yamlScalar(description)}`);
  lines.push(`skill_kind: ${skillKind}`);
  lines.push(`source_case_ids: [${sourceCaseIds.map(yamlScalar).join(', ')}]`);
  lines.push(`generated: ${new Date().toISOString()}`);
  lines.push(`evidence_count: ${entries.length}`);
  lines.push(`approval_rate: ${approvalRate}`);
  lines.push('---');
  lines.push('');

  // Trigger conditions
  lines.push('# Trigger Conditions');
  lines.push('');
  lines.push(triggers);
  lines.push('');

  // DO rules
  lines.push('# DO Rules');
  lines.push('');
  if (doRules.length > 0) {
    for (const rule of doRules) {
      lines.push(`- ${rule}`);
    }
  } else {
    lines.push('- No positive patterns recorded yet for this domain.');
  }
  lines.push('');

  // INSTEAD rules
  lines.push('# INSTEAD Rules');
  lines.push('');
  if (insteadRules.length > 0) {
    for (const rule of insteadRules) {
      lines.push(`- NEVER: ${rule}`);
    }
  } else {
    lines.push('- No recurring anti-patterns extracted.');
  }
  lines.push('');

  // Evidence
  lines.push('# Evidence');
  lines.push('');
  lines.push(`- **Skill kind**: ${skillKind}`);
  lines.push(`- **Source cases**: ${sourceCaseIds.join(', ')}`);
  lines.push(`- **Negative signals**: ${entries.length}`);
  lines.push(`- **Domain approval rate**: ${approvalRate}`);
  lines.push(`- **Tags**: ${tags.join(', ')}`);
  lines.push(`- **DO rules**: ${doRules.length}`);
  lines.push(`- **INSTEAD rules**: ${insteadRules.length}`);
  lines.push('');

  return lines.join('\n');
}

/**
 * Generate skill files from ThumbGate feedback logs.
 *
 * Reads the feedback log, clusters negative feedback by tag overlap,
 * gates every candidate behind deterministic frozen evals, records GEP
 * evolution provenance, and writes SKILL.md files for passing clusters.
 *
 * @param {object} [options]
 * @param {string} [options.feedbackDir] - Override feedback directory
 * @param {number} [options.minClusterSize] - Minimum entries per cluster (default 3)
 * @param {number} [options.minOccurrences] - Alias for minClusterSize (default 3)
 * @param {number} [options.minTagOverlap] - Minimum tag overlap for clustering (default 2)
 * @param {number} [options.maxBytes] - Frozen progressive-disclosure byte cap (default 16384)
 * @param {boolean} [options.dryRun] - If true, return results without writing files
 * @returns {{skillName: string, filePath: string, ruleCount: number, evidenceCount: number, skillKind: string, sourceCaseIds: string[], evalPassed: boolean}[]}
 */
function generateSkills(options) {
  if (!options) options = {};
  const feedbackDir = options.feedbackDir || discoverFeedbackDir();
  const minClusterSize = options.minOccurrences || options.minClusterSize || MIN_CLUSTER_SIZE;
  const minTagOverlap = options.minTagOverlap || MIN_TAG_OVERLAP;
  const maxBytes = options.maxBytes || MAX_SKILL_BYTES;
  const dryRun = options.dryRun || false;

  const logPath = path.join(feedbackDir, 'feedback-log.jsonl');
  const outputDir = path.join(feedbackDir, 'generated-skills');
  const auditLogPath = path.join(feedbackDir, 'skill-generation-audit.jsonl');

  const entries = parseFeedbackFile(logPath);
  if (entries.length === 0) return [];

  // Separate positive and negative entries
  const posEntries = [];
  const negEntries = [];
  for (const entry of entries) {
    const cls = classifySignal(entry);
    if (cls === 'positive') posEntries.push(entry);
    else if (cls === 'negative') negEntries.push(entry);
  }

  if (negEntries.length === 0) return [];

  // Cluster negative feedback by tag overlap
  const clusters = clusterByTags(negEntries, minTagOverlap);

  const results = [];

  for (const [key, cluster] of clusters) {
    if (cluster.entries.length < minClusterSize) continue;

    // Compute domain-scoped approval rate
    const clusterTags = cluster.tags;
    let domainPos = 0;
    const domainNeg = cluster.entries.length;
    for (const pe of posEntries) {
      if (tagOverlap(extractTags(pe), clusterTags) >= 1) domainPos++;
    }
    const domainTotal = domainPos + domainNeg;
    const approvalRate = domainTotal > 0
      ? `${((domainPos / domainTotal) * 100).toFixed(1)}%`
      : '0.0%';

    const doRules = buildDoRules(posEntries, clusterTags);
    const insteadRules = buildInsteadRules(cluster.entries);
    const ruleCount = doRules.length + insteadRules.length;
    const sourceCaseIds = extractSourceCaseIds(cluster.entries);
    const skillKind = classifySkillKind({ tags: clusterTags, entries: cluster.entries, doRules, insteadRules });

    const skillContent = generateSkillFromCluster({
      tags: clusterTags,
      entries: cluster.entries,
      doRules,
      insteadRules,
      approvalRate,
      skillKind,
      sourceCaseIds,
    });

    const skillName = slugify(clusterTags.slice(0, 3).join('-')) || 'unnamed';
    const fileName = `${skillName}.SKILL.md`;
    const filePath = path.join(outputDir, fileName);

    const evalResult = evaluateSkillCandidate({
      skillName,
      skillContent,
      evidenceCount: cluster.entries.length,
      minOccurrences: minClusterSize,
      sourceCaseIds,
      maxBytes,
    });

    if (!evalResult.passed) {
      if (!dryRun) {
        recordGepEvolution(feedbackDir, {
          minOccurrences: minClusterSize,
          maxBytes,
          event: {
            event: 'skill_promotion_blocked',
            skillName,
            skillKind,
            sourceCaseIds,
            failures: evalResult.failures,
          },
        });
      }
      continue;
    }

    if (!dryRun) {
      ensureDir(outputDir);
      fs.writeFileSync(filePath, skillContent, 'utf8');

      // Audit log
      appendJSONL(auditLogPath, {
        event: 'skill_generated',
        skillName,
        skillKind,
        sourceCaseIds,
        filePath,
        ruleCount,
        evidenceCount: cluster.entries.length,
        tags: clusterTags,
        approvalRate,
        timestamp: new Date().toISOString(),
      });

      recordGepEvolution(feedbackDir, {
        minOccurrences: minClusterSize,
        maxBytes,
        capsule: {
          skillName,
          skillKind,
          sourceCaseIds,
          evidenceCount: cluster.entries.length,
          ruleCount,
          approvalRate,
          bytes: evalResult.byteLength,
          sha256: crypto.createHash('sha256').update(skillContent).digest('hex').slice(0, 16),
          evalPassed: true,
          updatedAt: new Date().toISOString(),
        },
        event: {
          event: 'skill_promoted',
          skillName,
          skillKind,
          sourceCaseIds,
          evidenceCount: cluster.entries.length,
          bytes: evalResult.byteLength,
        },
      });
    }

    results.push({
      skillName,
      skillKind,
      sourceCaseIds,
      filePath,
      ruleCount,
      evidenceCount: cluster.entries.length,
      evalPassed: true,
    });
  }

  return results;
}

function parseNumericFlag(argv, flag) {
  const idx = argv.indexOf(flag);
  if (idx === -1 || idx + 1 >= argv.length) return undefined;
  const val = Number.parseInt(argv[idx + 1], 10);
  return Number.isFinite(val) && val > 0 ? val : undefined;
}

// ---------------------------------------------------------------------------
// CLI entry point
// ---------------------------------------------------------------------------

if (require.main === module) {
  try {
    const argv = process.argv.slice(2);
    const dryRun = argv.includes('--dry-run');
    const minOccurrences = parseNumericFlag(argv, '--min-occurrences');
    const maxBytes = parseNumericFlag(argv, '--max-bytes');
    const feedbackDir = argv.find((a, i) => !a.startsWith('-') && argv[i - 1] !== '--min-occurrences' && argv[i - 1] !== '--max-bytes');
    const results = generateSkills({
      feedbackDir: feedbackDir || undefined,
      minOccurrences,
      maxBytes,
      dryRun,
    });

    if (results.length === 0) {
      console.log('No clusters met the threshold for skill generation.');
    } else {
      console.log('Generated ' + results.length + ' skill(s):');
      for (const r of results) {
        console.log('  ' + r.skillName + ' [' + r.skillKind + '] — ' + r.ruleCount + ' rules, ' + r.evidenceCount + ' signals → ' + r.filePath);
      }
    }
    if (dryRun) console.log('(dry run — no files written)');
  } catch (err) {
    console.error('Error:', err.message);
    process.exit(1);
  }
}

module.exports = {
  generateSkills,
  generateSkillFromCluster,
  discoverFeedbackDir,
  clusterByTags,
  extractTags,
  parseFeedbackFile,
  classifySignal,
  buildSkillDescription,
  generalizeIncidentalDetails,
  extractSourceCaseIds,
  classifySkillKind,
  evaluateSkillCandidate,
  MAX_SKILL_BYTES,
};
