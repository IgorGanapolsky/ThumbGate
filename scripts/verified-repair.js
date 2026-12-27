'use strict';

/**
 * verified-repair.js — Fixture-local verified, reversible repair MVP (AGENT-4431).
 *
 * Strictly scoped to explicit opt-in, local reversible file/config fixes inside an
 * allowed directory. Rejects symlinks and hard links pointing outside `allowedRoot`,
 * writes atomically via temp-file + rename so partial writes never corrupt targets,
 * requires both the original failed check and an independent behavioral acceptance
 * check to pass (and verifies the target did not mutate during verification), and
 * rolls back automatically without overwriting concurrent human edits.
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

const HARD_DENY_SUBSTRINGS = Object.freeze([
  'git reset --hard',
  'drop table',
  'terraform destroy',
]);

const HARD_DENY_WORDS = new Set([
  'aws',
  'gcloud',
  'stripe',
  'sendgrid',
  'resend',
  'id_rsa',
  'credentials',
  'secret',
  'token',
  'password',
  'api_key',
  'apikey',
]);

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function tokenizeLower(text) {
  return String(text || '')
    .toLowerCase()
    .split(/[^a-z0-9_.-]+/)
    .filter(Boolean);
}

function hasEnvFileToken(text) {
  const parts = String(text || '').toLowerCase().split(/[\s"'=/\\]+/);
  return parts.some((p) => p === '.env' || p.startsWith('.env.'));
}

function hasDestructiveRmOrForcePush(text) {
  const lower = String(text || '').toLowerCase();
  for (const line of lower.split('\n')) {
    const words = line.trim().split(/\s+/).filter(Boolean);
    for (let i = 0; i < words.length; i += 1) {
      if (words[i] === 'rm') {
        const flags = words.slice(i + 1).filter((w) => w.startsWith('-')).join('');
        if (flags.includes('r') && flags.includes('f')) return true;
      }
      if (words[i] === 'git' && words[i + 1] === 'push' && words.slice(i + 2).some((w) => w === '--force' || w === '-f')) {
        return true;
      }
    }
  }
  return false;
}

function containsHardDeniedTarget(targetPath, patchContent, reason) {
  const combined = `${targetPath || ''}\n${patchContent || ''}\n${reason || ''}`;
  const lower = combined.toLowerCase();
  if (HARD_DENY_SUBSTRINGS.some((s) => lower.includes(s))) return true;
  if (hasEnvFileToken(combined)) return true;
  if (hasDestructiveRmOrForcePush(combined)) return true;
  const words = tokenizeLower(combined);
  return words.some((w) => HARD_DENY_WORDS.has(w) || w === 'api-key');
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

function atomicWriteFile(targetPath, buffer, mode) {
  const dir = path.dirname(targetPath);
  const tmpName = `.tg-repair-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`;
  const tmpPath = path.join(dir, tmpName);
  try {
    fs.writeFileSync(tmpPath, buffer, { mode: mode ?? 0o600, flag: 'wx' });
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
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

  // 3. Repair budget cap (preserve explicit 0, clamp upper bound to 1)
  const rawMax = maxAttempts === undefined || maxAttempts === null ? 1 : Number(maxAttempts);
  const effectiveMax = Number.isFinite(rawMax) ? Math.min(Math.max(rawMax, 0), 1) : 1;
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

  // 4. Preimage checkpoint & hard-link isolation check
  if (!fs.existsSync(resolvedTarget)) {
    return makeReceipt({
      outcome: OUTCOMES.WARNED,
      reason: 'missing_checkpoint_target',
      repairClass,
      targetPath: resolvedTarget,
      elapsedMs: elapsed(),
    });
  }

  const preStat = fs.lstatSync(resolvedTarget);
  if (!preStat.isFile()) {
    return makeReceipt({
      outcome: OUTCOMES.PREVENTED,
      reason: 'non_regular_file_rejected',
      repairClass,
      targetPath: resolvedTarget,
      elapsedMs: elapsed(),
    });
  }
  if (preStat.nlink > 1) {
    return makeReceipt({
      outcome: OUTCOMES.PREVENTED,
      reason: 'hard_link_rejected',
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

  // 7. Atomic single bounded write (temp file + rename avoids partial writes)
  const appliedBuffer = Buffer.from(proposedContent, 'utf8');
  const appliedSha256 = sha256(appliedBuffer);
  try {
    atomicWriteFile(resolvedTarget, appliedBuffer, preStat.mode & 0o777);
  } catch {
    return makeReceipt({
      outcome: OUTCOMES.UNKNOWN,
      reason: 'atomic_write_failed',
      repairClass,
      targetPath: resolvedTarget,
      preimageSha256,
      attemptsUsed: 1,
      elapsedMs: elapsed(),
    });
  }
  const appliedStat = fs.lstatSync(resolvedTarget);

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

  // Verify the target still holds our exact applied bytes after both checks finish
  const postStat = fs.existsSync(resolvedTarget) ? fs.lstatSync(resolvedTarget) : null;
  const postDiskSha = postStat && postStat.isFile() ? sha256(fs.readFileSync(resolvedTarget)) : null;
  const unchangedSinceApply = Boolean(
    postStat &&
    postStat.ino === appliedStat.ino &&
    postDiskSha === appliedSha256
  );

  if (failedCheckPassed && acceptanceCheckPassed) {
    if (!unchangedSinceApply) {
      return makeReceipt({
        outcome: OUTCOMES.UNKNOWN,
        reason: 'concurrent_edit_during_verification',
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

  // 8. Verification failed: safe rollback only if inode + bytes still match our exact applied write
  if (!unchangedSinceApply) {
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

  try {
    atomicWriteFile(resolvedTarget, preimageBuffer, preStat.mode & 0o777);
  } catch {
    return makeReceipt({
      outcome: OUTCOMES.UNKNOWN,
      reason: 'rollback_write_failed',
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
 * repair alternatives. Unverified thumbs-only signals are strictly capped so they
 * can never overtake candidates backed by independently verified resolutions.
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
        thumbsBonusUsed: 0,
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
      // Strictly cap unverified thumbs-only credit at +0.5 total so bare thumbs never override verified evidence.
      const remaining = Math.max(0, 0.5 - arm.thumbsBonusUsed);
      const delta = Math.min(0.1, remaining);
      arm.alpha += delta;
      arm.thumbsBonusUsed += delta;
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
      .sort((a, b) => {
        const aVerified = a.verifiedSuccesses > 0 ? 1 : 0;
        const bVerified = b.verifiedSuccesses > 0 ? 1 : 0;
        if (bVerified !== aVerified) return bVerified - aVerified;
        return b.posteriorMean - a.posteriorMean || b.verifiedSuccesses - a.verifiedSuccesses;
      });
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
