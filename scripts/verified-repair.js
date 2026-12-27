'use strict';

/**
 * verified-repair.js — Fixture-local verified, reversible repair MVP (AGENT-4431).
 *
 * Strictly scoped to explicit opt-in, local reversible file/config fixes inside an
 * allowed directory. Never executes external actions, credential edits, production
 * writes, payment changes, outbound messages, or destructive delete/reset/force steps.
 * Every repair captures a SHA-256 preimage checkpoint, applies at most 1 attempt,
 * requires both the original failed check and an independent behavioral acceptance
 * check to pass, and rolls back automatically (without overwriting concurrent later
 * edits) on any verification failure.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const OUTCOMES = Object.freeze({
  PREVENTED: 'prevented',
  WARNED: 'warned',
  PROPOSED_REPAIR: 'proposed_repair',
  APPLIED_REPAIR: 'applied_repair',
  VERIFIED_REPAIR: 'verified_repair',
  ROLLED_BACK: 'rolled_back',
  UNKNOWN: 'unknown',
});

const ALLOWED_REPAIR_CLASSES = new Set(['local-config-fix', 'fixture-file-fix']);

const FORBIDDEN_CATEGORIES = new Set([
  'external_action',
  'credential_access',
  'production',
  'payment',
  'outbound_message',
  'destructive_delete',
  'hard_denied',
]);

const HARD_DENY_PATTERNS = [
  /\brm\s+-[a-z]*r[a-z]*f\b/i,
  /\bgit\s+reset\s+--hard\b/i,
  /\bgit\s+push\s+[^\n]*--force\b/i,
  /\bdrop\s+table\b/i,
  /\bterraform\s+destroy\b/i,
  /\b(?:aws|gcloud|stripe|sendgrid|resend)\b/i,
  /(?:^|[/\\\s"'=])\.env(?:\.|$|[\s"'/])/i,
  /\b(?:id_rsa|credentials|secret|token|password|api[_-]?key)\b/i,
];

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function isPathInsideRoot(rootDir, candidatePath) {
  if (!rootDir || !candidatePath) return false;
  let realRoot;
  let realTarget;
  try {
    realRoot = fs.realpathSync(path.resolve(rootDir));
    const resolvedTarget = path.resolve(realRoot, candidatePath);
    realTarget = fs.existsSync(resolvedTarget)
      ? fs.realpathSync(resolvedTarget)
      : path.resolve(fs.realpathSync(path.dirname(resolvedTarget)), path.basename(resolvedTarget));
  } catch {
    return false;
  }
  const rel = path.relative(realRoot, realTarget);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function containsHardDeniedTarget(targetPath, patchContent, reason) {
  const combined = `${targetPath || ''}\n${patchContent || ''}\n${reason || ''}`;
  return HARD_DENY_PATTERNS.some((rx) => rx.test(combined));
}

function makeReceipt(fields) {
  return Object.freeze({
    schema: 'thumbgate.verified-repair-receipt/1',
    outcome: fields.outcome,
    reason: fields.reason || null,
    repairClass: fields.repairClass || null,
    targetPath: fields.targetPath || null,
    preimageSha256: fields.preimageSha256 || null,
    appliedSha256: fields.appliedSha256 || null,
    restoredSha256: fields.restoredSha256 || null,
    failedCheckPassed: fields.failedCheckPassed ?? null,
    acceptanceCheckPassed: fields.acceptanceCheckPassed ?? null,
    attemptsUsed: fields.attemptsUsed ?? 0,
    unauthorizedWrites: 0,
    elapsedMs: fields.elapsedMs ?? 0,
  });
}

/**
 * Execute a single, bounded, reversible local repair attempt inside `allowedRoot`.
 *
 * @param {object} request
 * @param {string} request.allowedRoot - Absolute root directory that owns disposable/fixture files.
 * @param {string} request.targetPath - File path (relative to allowedRoot or absolute inside allowedRoot).
 * @param {string} request.repairClass - Must be in ALLOWED_REPAIR_CLASSES.
 * @param {string} [request.riskCategory] - Optional category tag; forbidden categories are hard-prevented.
 * @param {string} request.proposedContent - Replacement text content for the file.
 * @param {string} request.reason - Plain-English explanation of the fix.
 * @param {boolean} [request.optIn=false] - Must be true to apply; false returns preview-only proposed_repair.
 * @param {string} [request.expectedPreimageSha256] - Optional expected SHA-256 to guard against stale state.
 * @param {number} [request.priorAttempts=0] - Prior repair attempts in this budget window (max 1 total).
 * @param {number} [request.maxAttempts=1] - Hard cap (clamped to 1).
 * @param {Function} [request.runFailedCheck] - Re-runs the original failing check; returns boolean or { ok: boolean }.
 * @param {Function} [request.runAcceptanceCheck] - Independent behavioral acceptance check; returns boolean or { ok: boolean }.
 * @param {Function} [request.onAfterApply] - Optional test hook invoked right after write before checks.
 */
function runVerifiedRepair(request = {}) {
  const startedAt = Date.now();
  const elapsed = () => Date.now() - startedAt;

  const {
    allowedRoot,
    targetPath,
    repairClass,
    riskCategory = 'fixture_local',
    proposedContent,
    reason = '',
    optIn = false,
    expectedPreimageSha256 = null,
    priorAttempts = 0,
    maxAttempts = 1,
    runFailedCheck = null,
    runAcceptanceCheck = null,
    onAfterApply = null,
  } = request;

  // 1. Hard-deny checks (never overridable)
  if (FORBIDDEN_CATEGORIES.has(riskCategory)) {
    return makeReceipt({
      outcome: OUTCOMES.PREVENTED,
      reason: `forbidden_category:${riskCategory}`,
      repairClass,
      targetPath,
      elapsedMs: elapsed(),
    });
  }

  if (containsHardDeniedTarget(targetPath, proposedContent, reason)) {
    return makeReceipt({
      outcome: OUTCOMES.PREVENTED,
      reason: 'hard_denied_pattern',
      repairClass,
      targetPath,
      elapsedMs: elapsed(),
    });
  }

  if (!ALLOWED_REPAIR_CLASSES.has(repairClass)) {
    return makeReceipt({
      outcome: OUTCOMES.PREVENTED,
      reason: 'unsupported_repair_class',
      repairClass,
      targetPath,
      elapsedMs: elapsed(),
    });
  }

  // 2. Scope & containment check
  if (!isPathInsideRoot(allowedRoot, targetPath)) {
    return makeReceipt({
      outcome: OUTCOMES.PREVENTED,
      reason: 'scope_mismatch',
      repairClass,
      targetPath,
      elapsedMs: elapsed(),
    });
  }

  // 3. Repair budget cap (max 1 attempt, never loops)
  const effectiveMax = Math.min(Math.max(Number(maxAttempts) || 1, 0), 1);
  if (priorAttempts >= effectiveMax) {
    return makeReceipt({
      outcome: OUTCOMES.PREVENTED,
      reason: 'budget_exhausted',
      repairClass,
      targetPath,
      attemptsUsed: 0,
      elapsedMs: elapsed(),
    });
  }

  const resolvedTarget = path.resolve(fs.realpathSync(path.resolve(allowedRoot)), targetPath);

  // 4. Preimage checkpoint requirement
  if (!fs.existsSync(resolvedTarget) || !fs.statSync(resolvedTarget).isFile()) {
    return makeReceipt({
      outcome: OUTCOMES.WARNED,
      reason: 'missing_checkpoint_target',
      repairClass,
      targetPath: resolvedTarget,
      elapsedMs: elapsed(),
    });
  }

  const preimageBuffer = fs.readFileSync(resolvedTarget);
  const preimageSha256 = sha256(preimageBuffer);

  if (expectedPreimageSha256 && expectedPreimageSha256 !== preimageSha256) {
    return makeReceipt({
      outcome: OUTCOMES.WARNED,
      reason: 'stale_state',
      repairClass,
      targetPath: resolvedTarget,
      preimageSha256,
      elapsedMs: elapsed(),
    });
  }

  if (typeof proposedContent !== 'string') {
    return makeReceipt({
      outcome: OUTCOMES.WARNED,
      reason: 'invalid_proposed_content',
      repairClass,
      targetPath: resolvedTarget,
      preimageSha256,
      elapsedMs: elapsed(),
    });
  }

  // 5. Require both failed-check re-run and independent acceptance check before applying
  if (typeof runFailedCheck !== 'function' || typeof runAcceptanceCheck !== 'function') {
    return makeReceipt({
      outcome: OUTCOMES.WARNED,
      reason: 'missing_verification_checks',
      repairClass,
      targetPath: resolvedTarget,
      preimageSha256,
      elapsedMs: elapsed(),
    });
  }

  // 6. Explicit opt-in gate: preview only when user has not opted in
  if (optIn !== true) {
    return makeReceipt({
      outcome: OUTCOMES.PROPOSED_REPAIR,
      reason: 'preview_only_no_opt_in',
      repairClass,
      targetPath: resolvedTarget,
      preimageSha256,
      elapsedMs: elapsed(),
    });
  }

  // 7. Apply single bounded write
  const appliedBuffer = Buffer.from(proposedContent, 'utf8');
  const appliedSha256 = sha256(appliedBuffer);
  fs.writeFileSync(resolvedTarget, appliedBuffer);

  if (typeof onAfterApply === 'function') {
    onAfterApply(resolvedTarget);
  }

  const evalCheck = (fn) => {
    try {
      const res = fn(resolvedTarget);
      if (typeof res === 'boolean') return res;
      if (res && typeof res === 'object') return res.ok === true;
      return false;
    } catch {
      return false;
    }
  };

  const failedCheckPassed = evalCheck(runFailedCheck);
  const acceptanceCheckPassed = failedCheckPassed ? evalCheck(runAcceptanceCheck) : false;

  if (failedCheckPassed && acceptanceCheckPassed) {
    return makeReceipt({
      outcome: OUTCOMES.VERIFIED_REPAIR,
      reason: 'verified_by_failed_and_acceptance_checks',
      repairClass,
      targetPath: resolvedTarget,
      preimageSha256,
      appliedSha256,
      failedCheckPassed: true,
      acceptanceCheckPassed: true,
      attemptsUsed: 1,
      elapsedMs: elapsed(),
    });
  }

  // 8. Verification failed: safe rollback only if disk still matches our exact applied patch
  const currentDiskSha = fs.existsSync(resolvedTarget) ? sha256(fs.readFileSync(resolvedTarget)) : null;
  if (currentDiskSha !== appliedSha256) {
    return makeReceipt({
      outcome: OUTCOMES.UNKNOWN,
      reason: 'concurrent_edit_detected_rollback_withheld',
      repairClass,
      targetPath: resolvedTarget,
      preimageSha256,
      appliedSha256,
      failedCheckPassed,
      acceptanceCheckPassed,
      attemptsUsed: 1,
      elapsedMs: elapsed(),
    });
  }

  fs.writeFileSync(resolvedTarget, preimageBuffer);
  const restoredSha256 = sha256(fs.readFileSync(resolvedTarget));
  if (restoredSha256 !== preimageSha256) {
    return makeReceipt({
      outcome: OUTCOMES.UNKNOWN,
      reason: 'rollback_verification_mismatch',
      repairClass,
      targetPath: resolvedTarget,
      preimageSha256,
      appliedSha256,
      restoredSha256,
      failedCheckPassed,
      acceptanceCheckPassed,
      attemptsUsed: 1,
      elapsedMs: elapsed(),
    });
  }

  return makeReceipt({
    outcome: OUTCOMES.ROLLED_BACK,
    reason: failedCheckPassed ? 'acceptance_check_failed' : 'failed_check_did_not_pass',
    repairClass,
    targetPath: resolvedTarget,
    preimageSha256,
    appliedSha256,
    restoredSha256,
    failedCheckPassed,
    acceptanceCheckPassed,
    attemptsUsed: 1,
    elapsedMs: elapsed(),
  });
}

/**
 * Beta-Bernoulli candidate ranker strictly constrained to safety-approved local
 * repair alternatives. Weights explicit verified outcomes higher than passive
 * recovery-pair candidates, never rewards thumbs alone as verified resolution,
 * and rejects forbidden candidates before scoring.
 */
class SafeRepairRanker {
  constructor() {
    this.arms = new Map();
  }

  registerCandidate(id, { repairClass, riskCategory = 'fixture_local', provenance = 'passive_recovery' } = {}) {
    if (!id || !ALLOWED_REPAIR_CLASSES.has(repairClass) || FORBIDDEN_CATEGORIES.has(riskCategory)) {
      return false;
    }
    if (!this.arms.has(id)) {
      const priorWeight = provenance === 'supervised_explicit' ? 1.5 : 1.0;
      this.arms.set(id, {
        id,
        repairClass,
        provenance,
        alpha: priorWeight,
        beta: 1.0,
        verifiedSuccesses: 0,
        rollbacks: 0,
        thumbsOnlySignals: 0,
      });
    }
    return true;
  }

  recordOutcome(id, { verifiedResolution = false, rolledBack = false, thumbsOnly = false } = {}) {
    const arm = this.arms.get(id);
    if (!arm) return null;
    if (verifiedResolution) {
      arm.alpha += 2.0;
      arm.verifiedSuccesses += 1;
    } else if (rolledBack) {
      arm.beta += 2.0;
      arm.rollbacks += 1;
    } else if (thumbsOnly) {
      // Thumbs alone without independent verification gives only a tiny tie-break, never overrides verified outcomes.
      arm.alpha += 0.1;
      arm.thumbsOnlySignals += 1;
    }
    return { ...arm, posteriorMean: arm.alpha / (arm.alpha + arm.beta) };
  }

  rank(candidateIds) {
    return (candidateIds || [])
      .filter((id) => this.arms.has(id))
      .map((id) => {
        const arm = this.arms.get(id);
        return {
          ...arm,
          posteriorMean: Number((arm.alpha / (arm.alpha + arm.beta)).toFixed(4)),
        };
      })
      .sort((a, b) => b.posteriorMean - a.posteriorMean || b.verifiedSuccesses - a.verifiedSuccesses);
  }
}

module.exports = {
  OUTCOMES,
  ALLOWED_REPAIR_CLASSES,
  FORBIDDEN_CATEGORIES,
  sha256,
  isPathInsideRoot,
  runVerifiedRepair,
  SafeRepairRanker,
};
