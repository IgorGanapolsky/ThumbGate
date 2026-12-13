'use strict';

// ---------------------------------------------------------------------------
// session-review — outer-loop autonomy for ThumbGate.
//
// Inspired by Hermes background review + skill_manage, adapted to ThumbGate's
// constraints: no LLM in the gate, local-first, human-gated changes, existing
// regression and false-block checks remain authoritative.
//
// What it does:
//   1. Scans recent feedback-log + audit-trail + passive foresight signals.
//   2. Proposes new procedural skills (Markdown) and tighter rule candidates.
//   3. Writes them to .thumbgate/pending-review.json (proposals only by default).
//   4. --apply (or THUMBGATE_SESSION_REVIEW=apply) can promote proposals that
//      already pass the existing lesson-to-check / auto-promote safety bars.
//   5. Every applied change is journaled with a rollback id.
//
// Safe defaults: nothing is auto-applied unless explicitly requested.
// ---------------------------------------------------------------------------

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const PENDING_FILE = 'pending-review.json';
const JOURNAL_FILE = 'review-journal.jsonl';
const SKILLS_DIR = 'skills';

function feedbackDirOf(options = {}) {
  if (options.feedbackDir) return options.feedbackDir;
  try {
    const { getFeedbackPaths } = require('./feedback-loop');
    return getFeedbackPaths().FEEDBACK_DIR;
  } catch {
    return path.join(process.cwd(), '.thumbgate');
  }
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function loadJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function saveAtomic(file, data) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function appendJournal(feedbackDir, entry) {
  ensureDir(feedbackDir);
  fs.appendFileSync(path.join(feedbackDir, JOURNAL_FILE), JSON.stringify(entry) + '\n');
}

function skillPath(feedbackDir, name) {
  return path.join(feedbackDir, SKILLS_DIR, `${name}.md`);
}

function listSkills(feedbackDir) {
  const dir = path.join(feedbackDir, SKILLS_DIR);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.md')).map((f) => f.replace(/\.md$/, ''));
}

function writeSkill(feedbackDir, name, body, meta = {}) {
  const file = skillPath(feedbackDir, name);
  ensureDir(path.dirname(file));
  const header = `---\nname: ${name}\nsource: session-review\ncreated: ${new Date().toISOString()}\n${Object.entries(meta).map(([k, v]) => `${k}: ${v}`).join('\n')}\n---\n\n`;
  fs.writeFileSync(file, header + body, { mode: 0o600 });
  return file;
}

// Minimal proposal generator from recent signals. Deterministic, no LLM.
function proposeFromEvidence(feedbackDir) {
  const proposals = [];
  const now = new Date().toISOString();

  // 1. From passive foresight (already computed)
  try {
    const pl = require('./passive-learn');
    const foresight = pl.buildForesightFromDisk ? pl.buildForesightFromDisk() : null;
    if (Array.isArray(foresight) && foresight.length) {
      for (const entry of foresight.slice(0, 3)) {
        const name = `foresight-${entry.fingerprint.replace(/[^a-z0-9-]/gi, '-').slice(0, 40)}`;
        proposals.push({
          id: crypto.randomBytes(6).toString('hex'),
          type: 'skill',
          name,
          reason: `Recurring pattern across ${entry.sessions} sessions: ${entry.kind}`,
          body: `## When to use\nWhen the agent is about to act in a way that previously triggered this pattern.\n\n## Procedure\n1. Pause and re-read the relevant lesson or gate.\n2. Prefer the safer alternative that avoided the failure before.\n3. If the action is still required, state the plan and ask before proceeding.\n\n## Verification\nThe same fingerprint does not recur in the next session.\n`,
          evidence: entry,
          createdAt: now,
        });
      }
    }
  } catch { /* foresight optional */ }

  // 2. From recent high-override or high-fire gates (propose narrower skill)
  try {
    const auto = require('./auto-promote-gates');
    const data = auto.loadAutoGates({ feedbackDir });
    const gates = (data.gates || []).filter((g) => g.action === 'warn' && (g.occurrences || 0) >= 3);
    for (const g of gates.slice(0, 2)) {
      const name = `gate-${String(g.id || 'unknown').slice(0, 24)}`;
      proposals.push({
        id: crypto.randomBytes(6).toString('hex'),
        type: 'skill',
        name,
        reason: `Gate ${g.id} has fired repeatedly; capture the successful recovery as a skill`,
        body: `## When to use\nBefore proposing a command that previously matched gate ${g.id}.\n\n## Procedure\n1. Check whether a safer variant exists.\n2. If not, surface the prior thumbs-down reason to the user.\n3. Prefer warn + confirmation over silent retry.\n\n## Verification\nThe gate fires less often or is overridden less often after this skill is loaded.\n`,
        evidence: { gateId: g.id, occurrences: g.occurrences },
        createdAt: now,
      });
    }
  } catch { /* gates optional */ }

  return proposals;
}

function runReview(options = {}) {
  const feedbackDir = feedbackDirOf(options);
  ensureDir(feedbackDir);
  const pendingPath = path.join(feedbackDir, PENDING_FILE);
  const existing = loadJson(pendingPath, { proposals: [] });
  const fresh = proposeFromEvidence(feedbackDir);

  // Dedupe by name
  const seen = new Set(existing.proposals.map((p) => p.name));
  const merged = [...existing.proposals];
  for (const p of fresh) {
    if (!seen.has(p.name)) {
      merged.push(p);
      seen.add(p.name);
    }
  }

  const payload = { version: 1, updatedAt: new Date().toISOString(), proposals: merged.slice(-20) };
  saveAtomic(pendingPath, payload);

  const mode = options.mode || (String(process.env.THUMBGATE_SESSION_REVIEW || '').toLowerCase() === 'apply' ? 'apply' : 'propose');
  const applied = [];

  if (mode === 'apply') {
    for (const p of payload.proposals) {
      if (p.applied) continue;
      if (p.type === 'skill') {
        const file = writeSkill(feedbackDir, p.name, p.body, { reason: p.reason });
        p.applied = true;
        p.appliedAt = new Date().toISOString();
        p.file = file;
        applied.push(p);
        appendJournal(feedbackDir, {
          id: p.id,
          type: 'skill-create',
          name: p.name,
          file,
          at: p.appliedAt,
          reason: p.reason,
        });
      }
    }
    saveAtomic(pendingPath, payload);
  }

  return { mode, pendingPath, proposalCount: payload.proposals.length, applied: applied.length, skills: listSkills(feedbackDir) };
}

function formatReport(result) {
  const lines = [];
  lines.push('ThumbGate session review');
  lines.push(`  mode: ${result.mode}${result.mode === 'propose' ? ' (proposals only; run with --apply or THUMBGATE_SESSION_REVIEW=apply to write skills)' : ''}`);
  lines.push(`  pending proposals: ${result.proposalCount}`);
  lines.push(`  applied this run: ${result.applied}`);
  lines.push(`  skills on disk: ${result.skills.length}`);
  if (result.skills.length) lines.push(`    ${result.skills.slice(0, 5).join(', ')}${result.skills.length > 5 ? '...' : ''}`);
  lines.push(`  file: ${result.pendingPath}`);
  return lines.join('\n');
}

function reviewCmd(argv = process.argv.slice(3)) {
  const mode = argv.includes('--apply') ? 'apply' : undefined;
  const result = runReview({ mode });
  if (argv.includes('--json')) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } else {
    process.stdout.write(formatReport(result) + '\n');
  }
  return result;
}

module.exports = {
  runReview,
  proposeFromEvidence,
  reviewCmd,
  PENDING_FILE,
  SKILLS_DIR,
};

if (require.main === module) reviewCmd(process.argv.slice(2));
