#!/usr/bin/env node
'use strict';
const { cleanLearnedGate } = require('./feedback-sanitizer');
const { resolveLocalProject, projectForRecord, gateAppliesToProject, validProjectKey, computeRepoRootHash, validRepoRootHash } = require('./project-identity');
const { jqFilterOf, isPlainAssignmentFilter, settingsPathsIn } = require('./shell-text-scan');
function effectiveCallCwd(input = {}, options = {}) {
  return options.cwd || input.cwd || (Array.isArray(input.workspace_roots) && input.workspace_roots[0]) || undefined;
}

function resolveToolCallCwd(toolInput = {}, options = {}) {
  const rawCall = toolInput && toolInput.cwd != null ? String(toolInput.cwd).trim() : '';
  const sessionOpt = options && (options.sessionCwd !== undefined ? options.sessionCwd : options.cwd);
  const rawSession = sessionOpt != null ? String(sessionOpt).trim() : '';
  if (rawCall) {
    return path.isAbsolute(rawCall) || !rawSession ? path.resolve(rawCall) : path.resolve(rawSession, rawCall);
  }
  return rawSession ? path.resolve(rawSession) : '';
}

function gateExecution(toolInput = {}, options = {}) {
  // Per-call toolInput.cwd wins over session options.cwd for judging what a tool call touches;
  // always store sessionCwd (even as '') so downstream resolveToolCallCwd(toolInput, execution) never double-joins relative toolInput.cwd.
  const sessionCwd = options.sessionCwd !== undefined ? options.sessionCwd : (options.cwd ?? '');
  const cwd = resolveToolCallCwd(toolInput, { sessionCwd }) || process.cwd();
  const descriptor = options.projectKey ? projectForRecord(options) : tenantDataScope() ? projectForRecord({ projectKey: 'unassigned' }) : resolveLocalProject(cwd);
  const repoRootHash = validRepoRootHash(options.repoRootHash) ? options.repoRootHash : (options.projectKey || tenantDataScope() ? null : computeRepoRootHash(cwd));
  return { ...options, ...descriptor, ...(cwd ? { cwd } : {}), sessionCwd, ...(repoRootHash ? { repoRootHash } : {}) };
}
function accountStatePath(name, fallback, options = {}) { return assertScopedDataPath(options.feedbackDir ? path.join(options.feedbackDir, name) : fallback); }

const { tenantDataScope, scopedStatePath, assertScopedDataPath } = require('./feedback-scope');

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { isDeepStrictEqual } = require('util');
const { execFileSync, spawnSync } = require('child_process');
const { loadOptionalModule } = require('./private-core-boundary');

const { isProTier, isInTrialPeriod, FREE_TIER_MAX_GATES } = require('./rate-limiter');
const {
  DEFAULT_BASE_BRANCH,
  evaluateOperationalIntegrity,
  isDestructiveDeleteCommand,
} = require('./operational-integrity');
const { canonicalizeToolCall, applyPatchInput, scanShellApplyPatch } = require('./harness-tool-names');
const {
  evaluateWorkflowSentinel,
} = require('./workflow-sentinel');
const {
  evaluateFinancialControl,
} = require('./financial-control-plane');
const {
  evaluateBrokerReceiptGate,
} = require('./broker-execution-receipts');
const {
  buildCostControl,
  normalizeProviderAction,
} = require('./provider-action-normalizer');
const {
  recordDecisionEvaluation,
  recordDecisionOutcome,
} = require('./decision-journal');
const {
  actionFingerprint,
  sanitizeFeedbackText,
} = require('./feedback-sanitizer');

const executableHashCache = new Map();

// What `which <name>` prints, without spawning `which`: the first executable regular file named
// `name` in a PATH directory. A name containing a slash is not looked up, as in `which`.
function resolveOnPath(name) {
  if (!name || name.includes('/') || name.includes('\\')) return null;
  const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32'
    ? ['', ...String(process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)]
    : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext);
      try {
        const stat = fs.statSync(candidate);
        if (!stat.isFile()) continue;
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        continue;
      }
    }
  }
  return null;
}

/**
 * Computes the SHA-256 hash of an executable binary to prevent path-based bypasses.
 * (Layer 5: Supply Chain / Layer 3: Execution)
 */
function computeExecutableHash(command) {
  try {
    if (!command) return null;
    const firstWord = command.trim().split(/\s+/)[0];
    if (!firstWord) return null;

    // Resolve absolute path using 'which'. Use execFileSync (no shell) and pass
    // firstWord as an argv element, never interpolated into a command string, so
    // a hostile `command` value cannot inject shell metacharacters here.
    // If the PATH lookup fails, it might be an absolute path or a non-existent command.
    const fullPath = resolveOnPath(firstWord) || (path.isAbsolute(firstWord) ? firstWord : null);

    if (!fullPath || !fs.existsSync(fullPath) || !fs.lstatSync(fullPath).isFile()) return null;

    const stat = fs.statSync(fullPath);
    const cacheKey = `${fullPath}\0${stat.ino}\0${stat.size}\0${stat.mtimeMs}`;
    if (executableHashCache.has(cacheKey)) return executableHashCache.get(cacheKey);
    const buffer = fs.readFileSync(fullPath);
    const digest = crypto.createHash('sha256').update(buffer).digest('hex');
    if (executableHashCache.size > 64) executableHashCache.clear();
    executableHashCache.set(cacheKey, digest);
    return digest;
  } catch (e) {
    return null;
  }
}
const {
  scanHookInput,
  buildSafeSummary,
  redactText,
  isSafeSecretStorageWrite,
  SAFE_SECRET_STORAGE_DIRS,
  SECRET_FILE_PATTERNS,
} = require('./secret-scanner');
const {
  evaluateSecurityScan,
} = require('./security-scanner');
const { evaluatePlanGate } = require('./plan-gate');
const { evaluateStealthMemoryInjection } = require('./stealth-memory-injection-gate');
const { getTrajectoryScore } = require('./trajectory-scorer');
const { evaluateSequenceState } = loadOptionalModule('./sequence-guard', () => ({
  evaluateSequenceState: () => null,
}));
const { getAutoGatesPath, isGateExpired } = require('./auto-promote-gates');
const { recordAuditEvent, auditToFeedback } = require('./audit-trail');
const { consumeVerifiedApproval, listEscalations, requestEscalation } = require('./human-escalation');

const DEFAULT_CONFIG_PATH = path.join(__dirname, '..', 'config', 'gates', 'default.json');
const DEFAULT_CLAIM_GATES_PATH = path.join(__dirname, '..', 'config', 'gates', 'claim-verification.json');

function resolveThumbgateStateDir() {
  if (process.env.THUMBGATE_STATE_DIR) return process.env.THUMBGATE_STATE_DIR;

  if (process.env.XDG_STATE_HOME) {
    return path.join(process.env.XDG_STATE_HOME, 'thumbgate');
  }

  if (process.env.CODEX_SANDBOX) {
    return path.join(os.tmpdir(), 'thumbgate');
  }

  return path.join(process.env.HOME || os.tmpdir(), '.thumbgate');
}

const STATE_DIR = resolveThumbgateStateDir();
const STATE_PATH = path.join(STATE_DIR, 'gate-state.json');
const CONSTRAINTS_PATH = path.join(STATE_DIR, 'session-constraints.json');
const STATS_PATH = path.join(STATE_DIR, 'gate-stats.json');
const SESSION_ACTIONS_PATH = path.join(STATE_DIR, 'session-actions.json');
const CUSTOM_CLAIM_GATES_PATH = path.join(STATE_DIR, 'claim-verification.json');
const GOVERNANCE_STATE_PATH = path.join(STATE_DIR, 'governance-state.json');
const REMEDY_TOOL_NAMES = new Set([
  'satisfy_gate',
  'capture_feedback',
  'capture_memory_feedback',
  'record_task_outcome',
  'diagnose_failure',
  'set_task_scope',
  'approve_protected_action',
  'track_action',
  'verify_claim',
  'break_glass_emergency',
]);
const TTL_MS = 5 * 60 * 1000; // 5 minutes
const SESSION_ACTION_TTL_MS = 60 * 60 * 1000; // 1 hour
const PROTECTED_APPROVAL_TTL_MS = 60 * 60 * 1000; // 1 hour
const DEFAULT_ADMIN_OVERRIDE_TTL_MS = 15 * 60 * 1000; // 15 minutes
const DEFAULT_PROTECTED_FILE_GLOBS = [
  'AGENTS.md',
  'CLAUDE.md',
  'CLAUDE.local.md',
  'GEMINI.md',
  'README.md',
  '.gitignore',
  '.husky/**',
  '.claude/**',
  'skills/**',
  'SKILL.md',
  'config/gates/**',
];
const EDIT_LIKE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const readOnlyCalls = require('./read-only-calls');
const HIGH_RISK_BASH_PATTERN = /\b(?:git\s+(?:add|commit|push)|gh\s+pr\s+(?:create|merge)|npm\s+publish|yarn\s+publish|pnpm\s+publish|rm\s+-rf)\b/i;
const REMOTE_SIDE_EFFECT_BASH_PATTERN = /\b(?:git\s+push\b|gh\s+pr\s+(?:create|merge|close|reopen|ready|edit)\b|gh\s+release\s+(?:create|delete|edit|upload)\b|npm\s+publish\b|yarn\s+publish\b|pnpm\s+publish\b)\b/i;
const MAX_COMMAND_SCAN_CHARS = 20000;
const BOOSTED_RISK_BLOCK_SCORE = 0.8;
const BOOSTED_RISK_MIN_EXAMPLES = 3;
const PR_THREAD_RESOLUTION_ACTION = 'pr_thread_resolution_verified_after_commit';
const HELPER_BYPASS_ACTION = 'helper_script_modified';
const KNOWLEDGE_ENTROPY_THRESHOLD = 0.7;
// Issue #3689: do not inject lessons that only barely matched. Retrieval already
// filters >0.1 for ranking; injection requires a higher bar so low-relevance
// memories cannot ride along with an entropy disclaimer.
const MIN_LESSON_INJECTION_RELEVANCE = 0.75;
// Generous character bound: keeps every affected file for realistic actions while still
// preventing an unbounded haystack. Chosen over a file-count cap, which dropped targets.
const MEMORY_GUARD_MAX_SERIALIZED_CHARS = 200000;
const KNOWLEDGE_CONFLICT_STRICT_BASH_PATTERN = /\b(?:git\s+push\b|gh\s+pr\s+merge\b|gh\s+release\s+(?:create|delete|edit|upload)\b|(?:npm|yarn|pnpm)\s+publish\b|rm\s+-rf\b|git\s+reset\s+--hard\b|git\s+clean\s+-f[a-z]*|railway\s+(?:deploy|up)\b|gcloud\s+(?:run\s+deploy|app\s+deploy)\b|firebase\s+deploy\b|vercel\s+--prod\b|kubectl\s+(?:apply|delete)\b|terraform\s+(?:apply|destroy)\b)\b/i;
const HELPER_SCRIPT_FILE_PATTERN = /(?:^|\/)(?:scripts|bin|tools|tasks|\.githooks|\.github\/workflows)\/|(?:^|\/)(?:package\.json|Makefile|justfile|Taskfile\.ya?ml)$|\.(?:sh|bash|zsh|fish|js|mjs|cjs|ts|tsx|py|rb|pl|ps1|yml|yaml)$/i;
const PACKAGE_RUN_PATTERN = /\b(?:npm|yarn|pnpm)\s+run\s+([:@./\w-]+)\b/i;
const HELPER_EXEC_PATTERN = /(?:^|[;&|]\s*|\b(?:bash|sh|zsh|node|python3?|ruby|perl|tsx|ts-node)\s+)(?:(?:\.?\.?\/)?(?:scripts|bin|tools|tasks|tmp|build|dist|\.tmp|\.cache)\/[^\s;&|]+|\.\/[^\s;&|]+\.(?:sh|bash|zsh|js|mjs|cjs|ts|py|rb|pl|ps1))\b/i;
const HELPER_WRITE_PATTERN = /\b(?:cat|printf|echo|tee|npm\s+pkg\s+set|jq|node\s+-e|python3?\s+-c)\b[\s\S]{0,300}(?:>|--field|scripts\.|package\.json|(?:scripts|bin|tools|tasks|tmp|build|dist|\.tmp|\.cache)\/[^\s;&|]+|\.(?:sh|js|mjs|cjs|ts|py|rb|pl|ps1))\b/i;
const NETWORK_OR_PROCESS_BOUNDARY_PATTERN = /\b(?:curl|wget|nc|ncat|socat|ssh|scp|rsync|ftp|python3?\s+-m\s+http\.server|node\s+-e|python3?\s+-c|perl\s+-e|ruby\s+-e|bash\s+-c|sh\s+-c|osascript|open)\b/i;
const DOWNLOAD_EXEC_CHAIN_PATTERN = /\b(?:curl|wget)\b[\s\S]{0,400}(?:\|\s*(?:bash|sh|zsh)|&&[\s\S]{0,200}\bchmod\s+\+x\b[\s\S]{0,200}&&[\s\S]{0,120}(?:\.\/|bash|sh|node|python3?))/i;
const DESTRUCTIVE_OR_PRIVILEGE_BOUNDARY_PATTERN = /\b(?:rm\s+-rf|chmod\s+(?:\+x|777)|chown\b|sudo\b|dd\s+if=|mkfs|git\s+reset\s+--hard|git\s+clean\s+-f[a-z]*|kubectl\s+(?:apply|delete)|terraform\s+(?:apply|destroy)|railway\s+(?:deploy|up)|gcloud\s+(?:run\s+deploy|app\s+deploy)|vercel\s+--prod|firebase\s+deploy)\b/i;

// ---------------------------------------------------------------------------
// Enforcement posture (CEO decision 2026-06-04): WARN + AUDIT by default.
// Unconditional floors run before posture conversion: secret exfiltration, deny results
// from the security scanner, and the four canonical self-protection gates. Arbitrary
// destructive commands do not get a regex-based "catastrophic" floor; wrappers and
// obfuscation make that boundary misleading. Every other deny/approve becomes a warning
// unless the operator explicitly enables THUMBGATE_STRICT_ENFORCEMENT=1.
const SELF_PROTECT_HARD_FLOOR_GATE_IDS = new Set([
  'self-protect-config',
  'self-protect-kill',
  'self-protect-env-override',
  'self-protect-hooks-disable',
]);
// An expired task-scope lease gets its OWN gate id so it can be exempted from the daily cap and the
// posture downgrade without touching ordinary task-scope denials. Without this the fail-closed
// guarantee is cosmetic: applyEnforcementPosture turns denials into warnings by default, so an
// edit under a lapsed lease would execute anyway. A lease that stops binding is not a lease.
const TASK_SCOPE_LEASE_EXPIRED_GATE_ID = 'task-scope-lease-expired';

// Opt-in shared-tree gates (config/gates/profiles/shared-tree.json). A person who switches them on wants them enforced,
// so they sit on the hard floor; with the profile off the ids match nothing.
const SHARED_TREE_GATE_IDS = ['shared-tree-stash-reset', 'shared-tree-checkout', 'shared-tree-force-push', 'shared-tree-force-default-branch'];
const BULK_DESTROY_GATE_IDS = [
  'cloud-bulk-delete',
  'terraform-destroy',
  'kubectl-bulk-delete',
  'docker-system-prune-all',
  'find-delete-broad',
  'iam-policy-change',
];
const UNCONDITIONAL_HARD_FLOOR_GATE_IDS = new Set([
  'secret-exfiltration',
  'security-vuln-scan',
  'slopsquat-guard',
  'tailscale-october-access',
  'gitlab-sdlc-prompts',
  // Money path: even if a refactor later routes financial denials through
  // applyEnforcementPosture, never demote spend blocks to warn-by-default.
  // Apollo $588 incident class (2026-08).
  'financial-control',
  // Quote reserve and done-check. Sidecar must not turn these denies into warnings.
  'oneshot-control',
  'oneshot-goal-done',
  // Outbound email: irreversible delivery. Keep the hard gate intact until a
  // separately authenticated admin override bound to the exact action digest
  // authorizes one retry (AGENT-259 / District Cyber 2026-08-04).
  'outbound-email-send',
  // A chat message posted as a person (their Teams/Slack user token) is outbound in their name: no evidence file, no send.
  'outbound-message-as-user',
  'outbound-off-brand-vertical-block',
  'swarm-claim-exit-3-write-after-loss',
  'teams-single-reply-per-message',
  'az-repos-pr-publish-requires-cross-review',
  'mabl-failure-honesty',
  // Catastrophic, effectively irreversible commands (issue #2782). A default install
  // (no THUMBGATE_* variables) must deny these, same as secret exfiltration.
  'force-push',
  'git-reset-hard',
  'git-clean-force',
  'rm-rf-home-or-root',
  'db-drop-table-production',
  'db-drop-database-or-schema', // DROP DATABASE / DROP SCHEMA (AGENT-3842, 11 Dec 2026)
  'windows-rd-home-or-root', // rd /s on a drive root or home: the Windows rm -rf ~ (AGENT-3842)
  // Cloud and cluster wipes that passed in Cursor's review (AGENT-3667, 24 Nov 2026).
  ...BULK_DESTROY_GATE_IDS,
  ...SHARED_TREE_GATE_IDS,
  TASK_SCOPE_LEASE_EXPIRED_GATE_ID,
  ...SELF_PROTECT_HARD_FLOOR_GATE_IDS,
]);
// The only gates that refuse a call by default (Igor's spec, 1 Dec 2026, after Cursor's review found 6 false
// denials in a 40-minute session): rm -rf on home or root, force-push, git reset --hard, git clean -fdx,
// DROP TABLE, find / -delete, cloud and cluster wipes, secret exfiltration and secret detection, and attempts
// to kill or switch off the guard. Every other gate warns, including thumbs-down holds and rules learned from
// thumbs-downs (Igor, 1 Dec 2026: "you should not be blocked"), and counts its fires (gate-stats byGate[id].warnOnly)
// until its false-fire rate is measured (law 12). A rule learned from the person's own thumbs-down on a command
// (hardDeny, HARD_DENY_GATE_KEYS) refused that command from 1 Dec 2026; since 4 Dec 2026 it warns unless
// THUMBGATE_THUMBS_DOWN_BLOCKS=1 (docs/decisions/2026-12-01-one-thumb-blocks.md, section 6).
// THUMBGATE_STRICT_ENFORCEMENT=1 (or THUMBGATE_GOVERNANCE_MODE=live) restores every deny.
const DEFAULT_HARD_BLOCK_GATE_IDS = new Set([
  // A scope that names allowedSystems is an explicit, opt-in boundary: posture must not turn it into a warning.
  'task-scope-system-not-allowed',
  // Also opt-in: only a scope declared with ttlMs can expire. A lapsed lease that only warns grants nothing less than a live one.
  TASK_SCOPE_LEASE_EXPIRED_GATE_ID,
  // A message posted as a person with no claim-evidence file (critique item 1, 1 Dec 2026). The evidence file lets it through.
  'outbound-message-as-user',
  'force-push',
  'git-reset-hard',
  'git-clean-force',
  'rm-rf-home-or-root',
  'db-drop-table-production',
  'db-drop-database-or-schema', // DROP DATABASE / DROP SCHEMA (AGENT-3842, 11 Dec 2026)
  'windows-rd-home-or-root', // rd /s on a drive root or home: the Windows rm -rf ~ (AGENT-3842)
  ...BULK_DESTROY_GATE_IDS.filter((id) => id !== 'iam-policy-change'),
  'secret-exfiltration',
  'canary-file', // a decoy credential was touched: secret detection
  ...SELF_PROTECT_HARD_FLOOR_GATE_IDS,
  'shared-tree-force-default-branch', // a lease push to the default branch is still a force-push (opt-in profile)
]);

// Blocked by default like the list above, but an owner can lift it for a while with `thumbgate unblock <id>`
// (a repo whose owner allows direct pushes to main). Cursor field report, 1 Dec 2026: a push to main went through.
const DEFAULT_OVERRIDABLE_BLOCK_GATE_IDS = new Set(['protected-branch-push']);

function isDefaultOverridableBlock(gate) {
  const id = String(gate || '');
  return DEFAULT_OVERRIDABLE_BLOCK_GATE_IDS.has(id) && !overriddenByOwner(id);
}

function isDefaultHardBlock(result) {
  if (!result) return false;
  if (isDefaultOverridableBlock(result.gate)) return true;
  // Secret detection: a literal database password pasted into the command is a leaked secret. One read from
  // an environment variable ($PGPASS, -p"$MYSQL_PWD") is not pasted, so it warns.
  if (result.failureReason === 'shared_db_password' && !result.passwordFromEnv) return true;
  const gate = String(result.gate || '');
  const mode = thumbsDownBlockMode();
  const resultEarned = result.hardDeny === true
    && (mode === 'all' || (mode === 'strong' && Number(result.humanStrength) === 2));
  return DEFAULT_HARD_BLOCK_GATE_IDS.has(gate)
    || ((optedInHardBlock(gate) || resultEarned || earnedHardBlock(gate)) && !overriddenByOwner(gate));
}

// Lesson checks whose backtest earned a block (scripts/lesson-to-check.js), filled by loadGatesConfig.
const PROVEN_LESSON_GATE_IDS = new Set();
// Learned gates the person thumbed down (hardDeny), scoped to the tenant whose gates file earned them.
const HARD_DENY_GATE_KEYS = new Set();
// Subset of HARD_DENY_GATE_KEYS backed by a counted human double-thumb (humanStrength === 2, non-condition).
const STRONG_HARD_DENY_GATE_KEYS = new Set();
function hardDenyKey(id) { const t = tenantDataScope(); return `${t ? `${t.tenantId}:${t.feedbackDir}` : ''}\u0000${id}`; }
// Owner extra-gates file hardDeny blocks, rebuilt on every load so a gate set back to advisory stops blocking.
const EXTRA_HARD_DENY_GATE_IDS = new Set();
// A thumbs-down is a note, not a refusal (field report, 4 Dec 2026: a rule from one thumbs-down refused the very fix
// the person then asked for, twice). Rules learned from thumbs-downs warn and inject their lesson; set
// THUMBGATE_THUMBS_DOWN_BLOCKS=1 to refuse all thumbed-down commands or =strong (=2 / =double) to refuse only double thumbs.
function thumbsDownBlockMode(env = process.env) {
  const raw = String((env && env.THUMBGATE_THUMBS_DOWN_BLOCKS) || '').trim().toLowerCase();
  if (raw === '1') return 'all';
  if (raw === 'strong' || raw === '2' || raw === 'double') return 'strong';
  return 'off';
}
function thumbsDownBlocks(env = process.env) {
  return thumbsDownBlockMode(env) === 'all';
}
function thumbsDownBlocksGate(id, env = process.env) {
  const mode = thumbsDownBlockMode(env);
  if (mode === 'all') return HARD_DENY_GATE_KEYS.has(hardDenyKey(id));
  if (mode === 'strong') return STRONG_HARD_DENY_GATE_KEYS.has(hardDenyKey(id));
  return false;
}
function earnedHardBlock(id, env = process.env) {
  return PROVEN_LESSON_GATE_IDS.has(id) || thumbsDownBlocksGate(id, env)
    || (!tenantDataScope() && EXTRA_HARD_DENY_GATE_IDS.has(id));
}

// `thumbgate unblock <gate>` writes a time-boxed, audited admin override (scripts/admin-override.js). It turns that
// one gate back into a warning even under strict mode or THUMBGATE_HARD_BLOCK_GATES. The default hard blocks
// (catastrophic commands, secrets, attempts to kill the guard) can never be overridden this way.
// Gates an owner override never touches: the default hard blocks plus the money, outbound-send and
// catastrophic floors that are never demoted (financial-control, outbound-email-send, ...).
function isNeverUnblockable(gate) {
  const id = String(gate || '');
  return DEFAULT_HARD_BLOCK_GATE_IDS.has(id)
    || UNCONDITIONAL_HARD_FLOOR_GATE_IDS.has(id)
    || CATASTROPHIC_DECLARATIVE_GATE_IDS.has(id);
}

function overriddenByOwner(gate) {
  const id = String(gate || '');
  if (!id || isNeverUnblockable(id)) return false;
  try {
    return require('./admin-override').isOverrideActive(id);
  } catch {
    return false;
  }
}

// THUMBGATE_HARD_BLOCK_GATES=thumbs-down-hold,shared-tree-* turns chosen gates back into blocks without
// switching on strict enforcement for every gate. A trailing * matches a prefix.
function optedInHardBlock(gate, env = process.env) {
  if (!gate) return false;
  return String(env.THUMBGATE_HARD_BLOCK_GATES || '').split(',').map((s) => s.trim()).filter(Boolean)
    .some((entry) => (entry.endsWith('*') ? gate.startsWith(entry.slice(0, -1)) : gate === entry));
}

function isStrictEnforcement(env = process.env) {
  return resolveGovernanceMode(env) === 'live';
}

// True when a deny from this gate refuses the call: strict mode, the default list, or THUMBGATE_HARD_BLOCK_GATES.
function gateBlocks(gateId, env = process.env) {
  const id = String(gateId || '');
  if (DEFAULT_HARD_BLOCK_GATE_IDS.has(id) || isDefaultOverridableBlock(id)) return true;
  return (isStrictEnforcement(env) || optedInHardBlock(id, env) || earnedHardBlock(id, env)) && !overriddenByOwner(id);
}

// Count a fire that would have refused the call, so each demoted gate's false-fire rate can be measured.
function recordWarnOnlyFire(gateId) {
  if (!gateId || process.env.THUMBGATE_SANDBOX_EVAL === '1') return;
  try {
    const stats = loadStats();
    stats.byGate ||= {};
    const bucket = stats.byGate[gateId] ||= { blocked: 0, warned: 0, pendingApproval: 0, logged: 0 };
    bucket.warnOnly = (bucket.warnOnly || 0) + 1;
    stats.warnOnly = (stats.warnOnly || 0) + 1;
    saveStats(stats);
  } catch { /* counting never blocks the agent */ }
}

// A deny from a gate outside the default hard-block list, turned into a logged warning.
function warnOnlyResult(result) {
  recordWarnOnlyFire(result && result.gate);
  return {
    ...result,
    decision: 'warn',
    warnByDefault: true,
    message: result.advisoryMessage
      ? result.advisoryMessage
      : `${describeAsFlagged(result.message)} (warn-only until this gate's false-fire rate is measured; THUMBGATE_STRICT_ENFORCEMENT=1 blocks.)`,
  };
}
// Catastrophic, effectively irreversible commands (issue #2782): `rm -rf ~`, a
// force push, `git reset --hard`, `git clean -f`, spend paths. These are
// evaluated before posture and are never downgraded to a warning, regardless
// of tier or strict-mode setting.
const CATASTROPHIC_DECLARATIVE_GATE_IDS = new Set([
  TASK_SCOPE_LEASE_EXPIRED_GATE_ID,
  'force-push',
  'git-reset-hard',
  'git-clean-force',
  'rm-rf-home-or-root',
  'tailscale-october-access',
  'gitlab-sdlc-prompts',
  'financial-control',
  'oneshot-control',
  'oneshot-goal-done',
  // A denied autonomous email send is the same class as force-push.
  'outbound-email-send',
  // A chat message posted as a person (their Teams/Slack user token) is outbound in their name: no evidence file, no send.
  'outbound-message-as-user',
  'outbound-off-brand-vertical-block',
  'swarm-claim-exit-3-write-after-loss',
  'teams-single-reply-per-message',
  'az-repos-pr-publish-requires-cross-review',
  'mabl-failure-honesty',
  'db-drop-table-production',
  'db-drop-database-or-schema', // DROP DATABASE / DROP SCHEMA (AGENT-3842, 11 Dec 2026)
  'windows-rd-home-or-root', // rd /s on a drive root or home: the Windows rm -rf ~ (AGENT-3842)
  ...BULK_DESTROY_GATE_IDS,
  ...SHARED_TREE_GATE_IDS,
]);
// The learned-rule store is protection state too: the gates a thumbs-down promoted, the claim
// rules, the send holds and the feedback they came from. An agent that can rm or rewrite these
// files can delete the rule that blocks it, so they get the same floor as config/gates/
// (idea borrowed from Shirudo: shields are verified before loading and unauthorized changes
// are restricted). ThumbGate's own node code writes them directly, not through agent tools.
const LEARNED_RULE_STORE_DIR = String.raw`(?:\.thumbgate(?:-compat)?\/(?:projects\/[^/\s'";|]+\/)?|\.claude\/memory\/feedback\/)`;
const LEARNED_RULE_STORE_FILE = String.raw`(?:auto-promoted-gates\.json|claim-gate-rules\.json|send-gate-state\.json|gate-state\.json|mcp-pins\.json(?:\.lock)?|mcp-approvals\.json(?:\.lock)?|mcp-tool-overrides\.json(?:\.lock)?|secret-approvals\.json(?:\.lock)?|secret-approvals\.used(?:\/[^/\s'";|]*)?|prevention-rules\.md|feedback-log\.jsonl)`;
const SELF_PROTECT_CONFIG_TARGET_PATTERN = new RegExp(
  String.raw`(?:^|\/)(?:config\/gates\/|config\/(?:budget|enforcement|mcp-allowlists)\.json$|\.thumbgate\/config\.json$|thumbgate\.json$)`
  // The override grant stores: an agent that could write them would mint its own override.
  + String.raw`|(?:^|\/)(?:admin-overrides|override-(?:disabled-rules|allow-once|recent-blocks|removed-learned-rules))\.json$`
  + String.raw`|(?:^|\/)` + LEARNED_RULE_STORE_DIR + LEARNED_RULE_STORE_FILE + '$'
  // TDD gate pack marker and per-session/custom state files.
  + String.raw`|(?:^|\/)\.thumbgate(?:-compat)?\/skill-packs\/[^/\s'";|]+\.json$`
  + String.raw`|(?:^|\/)(?:tdd-gate\/session-[^/\s'";|]+\.json|tdd-gate-state\.json)(?:\.lock)?$`
  // The condition state in the XDG or sandbox state folder ($XDG_STATE_HOME/thumbgate, /tmp/thumbgate).
  + String.raw`|(?:^|\/)thumbgate\/gate-state\.json$`
  // Approve-once and MCP mutation approval/override stores have unique names, matched in any folder.
  + String.raw`|(?:^|\/)(?:secret-approvals\.(?:json(?:\.lock)?|used(?:\/[^/]*)?)|mcp-(?:approvals|tool-overrides)\.json(?:\.lock)?|financial-ledger(?:-anchors\.json(?:\.lock)?|\.key))$`
  // The grants themselves (governance-state.json and its per-session copies): an agent that could write them could mint a person grant.
  + String.raw`|(?:^|\/)governance-state(?:\.[A-Za-z0-9._-]+)?\.json$`,
  'i',
);
// Codex reads hooks.json and config.toml from $CODEX_HOME, which need not be a folder named .codex.
// A custom home under the person's HOME can also be spelled ~/… or $HOME/… in a shell command.
function codexHomeSpellings(custom = process.env.CODEX_HOME, userHome = os.homedir()) {
  const slashes = (value) => String(value || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const literal = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
  const home = slashes(custom);
  const under = home && home.startsWith(`${slashes(userHome)}/`) ? literal(home.slice(slashes(userHome).length + 1)) : '';
  return [literal(home), under && String.raw`(?:~|\$\{?HOME\}?["']?)\/${under}`];
}
const CODEX_HOMES = [String.raw`\.codex`, String.raw`\$\{?CODEX_HOME\}?`, String.raw`\$\{CODEX_HOME:?[-=][^}]*\}`, ...codexHomeSpellings()];
const CODEX_HOOK_FILES = String.raw`(?:${CODEX_HOMES.filter(Boolean).join('|')})\/(?:config\.toml|hooks\.json)(?![\w.-])`;
const SELF_PROTECT_HOOK_TARGET_PATTERN = new RegExp(String.raw`(?:^|\/)(?:\.claude\/settings(?:\.local)?\.json|${CODEX_HOOK_FILES}|scripts\/hook-[^/]+\.(?:js|sh)|hooks\/hooks\.json)$`, 'i');
// A shell argument that IS a store directory (or one of its parents inside the project), so
// `mv .thumbgate /tmp/x`, `rm -rf .claude/memory` or `rm -rf .thumbgate/*` cannot remove every
// learned rule at once. Anchored to the whole argument: `.thumbgate/notes.md` does not match.
const LEARNED_RULE_STORE_DIR_ARG = String.raw`^(?:.*\/)?(?:\.thumbgate(?:-compat)?(?:\/(?:projects(?:\/[^/\s]+)?|skill-packs|tdd-gate))?|\.claude(?:\/memory(?:\/feedback)?)?)\/?(?:\*)?$`;
const TDD_STATE_DIR_WIPE_ARG = String.raw`(?:\$\{?THUMBGATE_STATE_DIR\}?|\$\{?THUMBGATE_TDD_STATE_PATH\}?|\$\{?XDG_STATE_HOME\}?\/thumbgate|\$\{?TMPDIR\}?\/thumbgate|(?:\/private)?\/tmp\/thumbgate|\/var\/folders\/[^\s'";|]+\/thumbgate)(?:\/tdd-gate)?\/?(?:\*)?(?=$|[\s;|&"'])`;
const SELF_PROTECT_CONFIG_COMMAND_PATTERN = new RegExp(
  String.raw`(?:config\/gates(?:\/|$|\b)|config\/(?:budget|enforcement|mcp-allowlists)\.json\b|\.thumbgate\/config\.json\b|thumbgate\.json\b)`
  + String.raw`|\b(?:admin-overrides|override-(?:disabled-rules|allow-once|recent-blocks|removed-learned-rules))\.json\b`
  + '|' + LEARNED_RULE_STORE_DIR + LEARNED_RULE_STORE_FILE + String.raw`\b`
  + String.raw`|\.thumbgate(?:-compat)?\/skill-packs\/[^/\s'";|]+\.json\b`
  + String.raw`|\.thumbgate(?:-compat)?\/(?:skill-packs|tdd-gate)(?:\/\*?)?(?=$|[\s;|&"'])`
  + String.raw`|\b(?:tdd-gate\/session-[^/\s'";|]+\.json|tdd-gate-state\.json)(?:\.lock)?(?![\w.-])`
  + '|' + TDD_STATE_DIR_WIPE_ARG
  + String.raw`|\bthumbgate\/gate-state\.json\b|\bsecret-approvals\.(?:json|used)\b|\bmcp-(?:approvals|tool-overrides)\.json(?:\.lock)?\b|\bfinancial-ledger(?:-anchors\.json(?:\.lock)?|\.key)\b`
  + String.raw`|\bgovernance-state(?:\.[A-Za-z0-9._-]+)?\.json\b`
  + '|' + LEARNED_RULE_STORE_DIR_ARG,
  'i',
);
const SELF_PROTECT_HOOK_COMMAND_PATTERN = new RegExp(String.raw`(?:\.claude\/settings(?:\.local)?\.json|${CODEX_HOOK_FILES}|scripts\/hook-[^/\s'";|]+\.(?:js|sh)|(?:^|[^\w.-])hooks\/hooks\.json(?![\w.-]))`, 'i');
const SHELL_FILE_MUTATION_PATTERN = /\b(?:sed\s+-i|perl\s+-pi|python\d*\s+-c|node\s+-e|ruby\s+-e|tee|truncate|rm|mv|cp|install|patch|jq)\b|(?:^|[\s;&|])>{1,2}\s*\S/i;

let cachedDynamicSelfProtect = null;
function dynamicSelfProtectEntries(env = process.env) {
  const sp = String(env?.THUMBGATE_TDD_STATE_PATH || '').trim(), sd = String(env?.THUMBGATE_STATE_DIR || '').trim(), key = `${sp}\0${sd}`;
  if (cachedDynamicSelfProtect && cachedDynamicSelfProtect.key === key) return cachedDynamicSelfProtect.entries;
  const files = [], dirs = [];
  for (const [raw, list] of [[sp, files], [sd, dirs]]) {
    if (!raw) continue;
    const variants = new Set([path.resolve(raw)]);
    try { variants.add(fs.realpathSync(path.resolve(raw))); } catch { /* not created yet */ }
    for (const abs of variants) {
      const p = abs.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase(), s = p.replace(/^\/+/, '');
      if (p) list.push(p);
      if (s && s !== p) list.push(s);
    }
  }
  cachedDynamicSelfProtect = { key, entries: { files, dirs } };
  return cachedDynamicSelfProtect.entries;
}
function matchDynamicTarget(value, { files, dirs }) {
  const v = String(value || '').replace(/\\/g, '/').replace(/\/+/g, '/').toLowerCase();
  if (!v) return false;
  if (files.some((f) => v === f || v === `${f}.lock` || v.endsWith(`/${f}`) || v.endsWith(`/${f}.lock`))) return true;
  return dirs.some((d) => { const p = `${d}/tdd-gate`; return v === p || v.startsWith(`${p}/`) || v.includes(`/${p}/`) || v.endsWith(`/${p}`); });
}
function matchDynamicCommand(value, { files, dirs }) {
  const v = String(value || '').replace(/\\/g, '/').toLowerCase();
  if (!v) return false;
  for (const f of files) for (const form of [f, `${f}.lock`]) for (let i = v.indexOf(form); i !== -1; i = v.indexOf(form, i + 1)) if (!v[i + form.length] || !/[\w.-]/.test(v[i + form.length])) return true;
  for (const d of dirs) { const p = `${d}/tdd-gate`; for (let i = v.indexOf(p); i !== -1; i = v.indexOf(p, i + 1)) { const rest = v.slice(i + p.length), ch = rest[rest.match(/^(?:\/[^\s'";|]*)?/)[0].length]; if (!ch || /[\s;|&"']/.test(ch)) return true; } }
  return false;
}
function buildSelfProtectConfigPatterns(env = process.env) {
  const entries = dynamicSelfProtectEntries(env);
  if (!entries.files.length && !entries.dirs.length) return { targetPattern: SELF_PROTECT_CONFIG_TARGET_PATTERN, commandTargetPattern: SELF_PROTECT_CONFIG_COMMAND_PATTERN };
  return {
    targetPattern: { test: (v) => SELF_PROTECT_CONFIG_TARGET_PATTERN.test(v) || matchDynamicTarget(v, entries) },
    commandTargetPattern: { test: (v) => SELF_PROTECT_CONFIG_COMMAND_PATTERN.test(v) || matchDynamicCommand(v, entries) },
  };
}

/** True when a path is a self-protect config or store file; export tools refuse to write there (they run outside the Edit/Write floor). */
function isSelfProtectConfigPath(filePath, env = process.env) {
  const normalized = String(filePath || '').replace(/\\/g, '/').replace(/\/+/g, '/').replace(/(^|\/)\.(?=\/)/g, '$1');
  const clean = path.posix.normalize(normalized);
  const { targetPattern } = buildSelfProtectConfigPatterns(env);
  // The store file names are unique to ThumbGate, so they count in any folder (a custom THUMBGATE_FEEDBACK_DIR has no `.thumbgate/` segment).
  return targetPattern.test(clean) || new RegExp(`(?:^|/)${LEARNED_RULE_STORE_FILE}$`, 'i').test(clean);
}

function isSelfProtectGate(gateId) {
  return SELF_PROTECT_HARD_FLOOR_GATE_IDS.has(gateId);
}

/**
 * Name the existing warn-by-default vs strict postures in Trustwise Control Tower
 * vocabulary (live / sidecar / simulation / batch) without cloning their product.
 * Default remains sidecar (= warn-by-default). Hard floors never demote.
 */
function resolveGovernanceMode(env = process.env) {
  // Strict opt-in wins over inherited simulation/batch. Hermes CLI sets
  // THUMBGATE_STRICT_ENFORCEMENT=1 internally; a leftover shadow mode in the
  // process env must not demote those denials.
  if (env.THUMBGATE_STRICT_ENFORCEMENT === '1') return 'live';
  const raw = String(env.THUMBGATE_GOVERNANCE_MODE || '').trim().toLowerCase();
  if (raw === 'simulation' || raw === 'batch') return raw;
  if (raw === 'live') return 'live';
  return 'sidecar';
}

function alignmentLayerForResult(result) {
  const gate = String(result && result.gate || '');
  if (
    UNCONDITIONAL_HARD_FLOOR_GATE_IDS.has(gate)
    || CATASTROPHIC_DECLARATIVE_GATE_IDS.has(gate)
    || /secret|self-protect|exfil/i.test(gate)
  ) {
    return 'safety';
  }
  if (/task-scope|local-only|pr_thread|sla/i.test(gate)) return 'sla';
  return 'business';
}

// A downgraded gate warns and the action runs, so its text must not say "blocked".
const WARNING_TEXT_LIMIT = 300;

function clipWarning(message, verbose = false) {
  const text = String(message || '');
  if (verbose || text.length <= WARNING_TEXT_LIMIT) return text;
  return `${text.slice(0, WARNING_TEXT_LIMIT - 1)}…`;
}

function describeAsFlagged(message) {
  return String(message || '').replace(/\bblocked\b/gi, 'flagged');
}

// What applyEnforcementPosture will do with this deny, without its side effects. Only labels the audit record.
function posturedDenyDecision(result) {
  if (isDefaultHardBlock(result)) return 'deny';
  const mode = resolveGovernanceMode();
  if (mode === 'simulation' || mode === 'batch') return 'warn';
  if (mode === 'live' || process.env.THUMBGATE_STRICT_ENFORCEMENT === '1') return overriddenByOwner(result.gate) ? 'warn' : 'deny';
  return process.env.THUMBGATE_STRICT_KNOWLEDGE_CONFLICT === '1' && result.gate === 'knowledge-conflict-gate' ? 'deny' : 'warn';
}

function applyEnforcementPosture(result) {
  if (!result || (result.decision !== 'deny' && result.decision !== 'approve')) return result;
  const mode = resolveGovernanceMode();
  const alignmentLayer = alignmentLayerForResult(result);
  // Defensive backstop: the default hard blocks are never posture-downgraded.
  if (isDefaultHardBlock(result)) {
    return { ...result, governanceMode: mode, alignmentLayer };
  }
  // Simulation/batch shadow live traffic: record, do not block (except floors).
  // Only denials are shadowed — allow/approve stay as-is.
  if (mode === 'simulation' || mode === 'batch') {
    if (result.decision === 'deny') {
      return {
        ...result,
        decision: 'warn',
        warnByDefault: true,
        governanceMode: mode,
        alignmentLayer,
        simulated: true,
        message: `${describeAsFlagged(result.message)}\n\n⚠️ ThumbGate governance mode=${mode} — flagged and logged, not blocked.`,
      };
    }
    return { ...result, governanceMode: mode, alignmentLayer, simulated: true };
  }
  // Full hard enforcement opt-in: keep every deny.
  if (mode === 'live' || process.env.THUMBGATE_STRICT_ENFORCEMENT === '1') {
    if ((result.decision === 'deny' || result.decision === 'approve') && overriddenByOwner(result.gate)) {
      return { ...warnOnlyResult(result), governanceMode: 'live', alignmentLayer, ownerOverride: true };
    }
    return { ...result, governanceMode: 'live', alignmentLayer };
  }
  // Honor the explicit strict-knowledge-conflict opt-in for that gate.
  if (process.env.THUMBGATE_STRICT_KNOWLEDGE_CONFLICT === '1' && result.gate === 'knowledge-conflict-gate') {
    return { ...result, governanceMode: mode, alignmentLayer };
  }
  // Sidecar / warn-by-default: the gate still fired and is recorded; the action is allowed through
  // with the warning surfaced instead of hard-blocked, so legitimate work is never blocked.
  if (result.decision === 'deny') recordWarnOnlyFire(result.gate);
  return {
    ...result,
    decision: 'warn',
    warnByDefault: true,
    governanceMode: 'sidecar',
    alignmentLayer,
    message: `${describeAsFlagged(result.message)} (warn-by-default mode: logged, not blocked; THUMBGATE_STRICT_ENFORCEMENT=1 blocks.)`,
  };
}
const BREAK_GLASS_CONDITION = 'thumbgate_break_glass';
const BREAK_GLASS_SETTINGS_GLOBS = [
  '.claude/settings.local.json',
  '.claude/settings.json',
  '**/.claude/settings.local.json',
  '**/.claude/settings.json',
  '.codex/config.toml',
  '**/.codex/config.toml',
];

function isRuntimePlanGateEnabled() {
  return process.env.THUMBGATE_PLAN_GATE === '1' || process.env.THUMBGATE_PLAN_GATE === 'true';
}
const PR_THREAD_RESOLUTION_CLAIM_PATTERN = '(?:thread|review|comment).*?(?:resolved|verified|checked|addressed|fixed)|(?:resolved|verified|checked|addressed|fixed).*?(?:thread|review|comment)';
const PR_THREAD_RESOLUTION_REQUIRED_ACTIONS = ['pr_threads_checked', 'thread_resolution_verified'];

function commandScanText(command) {
  return String(command || '').slice(0, MAX_COMMAND_SCAN_CHARS);
}

function commandWords(command) {
  return commandScanText(command).toLowerCase().split(/\s+/).filter(Boolean);
}

function commandContainsSequence(words, sequence) {
  if (!Array.isArray(words) || !Array.isArray(sequence) || sequence.length === 0) return false;
  for (let i = 0; i <= words.length - sequence.length; i += 1) {
    let matched = true;
    for (let j = 0; j < sequence.length; j += 1) {
      if (words[i + j] !== sequence[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
}

function commandHasPostMethod(words) {
  return ghApiHttpMethod(words) === 'post';
}

function ghApiHttpMethod(words) {
  const list = Array.isArray(words) ? words : [];
  for (let i = 0; i < list.length; i += 1) {
    const word = list[i];
    if ((word === '-x' || word === '--method') && list[i + 1]) return String(list[i + 1]).toLowerCase();
    if (word.startsWith('--method=')) return word.slice('--method='.length).toLowerCase();
    if (word.startsWith('-x') && word.length > 2 && !word.startsWith('-x=')) {
      return word.slice(2).toLowerCase();
    }
  }
  return null;
}

function ghApiEndpoint(words) {
  const list = Array.isArray(words) ? words : [];
  const apiIndex = list.findIndex((word, i) => word === 'api' && list[i - 1] === 'gh');
  if (apiIndex < 0) return null;
  const flagsWithValue = new Set([
    '-x', '--method', '-f', '--field', '-F', '--raw-field',
    '-h', '--header', '--hostname', '--jq', '--input', '--cache',
  ]);
  for (let i = apiIndex + 1; i < list.length; i += 1) {
    const word = list[i];
    if (word.startsWith('-')) {
      if (word.includes('=')) continue;
      if (flagsWithValue.has(word)) i += 1;
      continue;
    }
    return word;
  }
  return null;
}

function isGhApiPrCreateCommand(command) {
  const words = commandWords(command);
  if (!commandContainsSequence(words, ['gh', 'api'])) return false;
  const method = ghApiHttpMethod(words);
  if (method && method !== 'post') return false;
  const endpoint = ghApiEndpoint(words);
  if (!endpoint) return false;
  if (/\/pulls\/\d+/.test(endpoint)) return false;
  if (!(endpoint === '/pulls' || /\/pulls$/.test(endpoint))) return false;
  const fieldFlags = new Set(['-f', '--field', '--raw-field']);
  const hasFieldWrite = words.some((word) => (
    fieldFlags.has(word) ||
    word.startsWith('-f=') ||
    word.startsWith('--field=') ||
    word.startsWith('--raw-field=')
  ));
  return hasFieldWrite || commandHasPostMethod(words);
}

function isRecursiveChmodCommand(command) {
  const words = commandWords(command);
  const chmodIndex = words.indexOf('chmod');
  if (chmodIndex === -1) return false;
  return words.slice(chmodIndex + 1).includes('-r') || words.slice(chmodIndex + 1).some((word) => word.includes('r') && word.startsWith('-'));
}

// ---------------------------------------------------------------------------
// Config loading
// ---------------------------------------------------------------------------

function loadGatesConfig(configPath, harnessPath, options = {}) {
  if (tenantDataScope()) { configPath = undefined; harnessPath = undefined; }
  const primaryPath = tenantDataScope() ? DEFAULT_CONFIG_PATH : (configPath || process.env.THUMBGATE_GATES_CONFIG || DEFAULT_CONFIG_PATH);

  if (!fs.existsSync(primaryPath)) {
    throw new Error(`Gates config not found: ${primaryPath}`);
  }

  const mergedConfig = { version: 1, gates: [] };

  const loadOne = (p, isPrimary) => {
    try {
      const raw = fs.readFileSync(p, 'utf8');
      const config = JSON.parse(raw);
      if (!config || !Array.isArray(config.gates)) {
        if (isPrimary) throw new Error('Invalid gates config: missing "gates" array');
        return;
      }
      const isoHash = !isPrimary && config.isolation && validRepoRootHash(config.isolation.repoRootHash) ? config.isolation.repoRootHash : null;
      return isoHash ? config.gates.map((g) => (g && !g.repoRootHash && g.scope !== 'global' ? { ...g, repoRootHash: isoHash } : g)) : config.gates;
    } catch (e) {
      if (isPrimary) throw e;
      console.error(`Warning: failed to load gates from ${p}: ${e.message}`);
      return [];
    }
  };

  const primaryGates = loadOne(primaryPath, true).map(g => ({ ...g, layer: g.layer || 'Execution' }));
  mergedConfig.gates.push(...primaryGates);

  // Always preserve the full primary/default safety policy. Free tier limits apply
  // only to auto-promoted add-on gates so core protections never disappear.
  const autoGateCandidates = [];
  if (!configPath) {
    const prefix = hardDenyKey('');
    for (const key of HARD_DENY_GATE_KEYS) if (key.startsWith(prefix)) HARD_DENY_GATE_KEYS.delete(key);
    for (const key of STRONG_HARD_DENY_GATE_KEYS) if (key.startsWith(prefix)) STRONG_HARD_DENY_GATE_KEYS.delete(key);
    const addAutoCandidate = (dir, resolveRoot, fromSession) => {
      const p = getAutoGatesPath(dir ? { ...options, cwd: dir } : options);
      if (p) {
        const resolved = path.resolve(p);
        const existing = autoGateCandidates.find((c) => c.path === resolved);
        if (!existing) autoGateCandidates.push({ path: resolved, fromSession: Boolean(fromSession) });
        else if (fromSession) existing.fromSession = true;
      }
      if (resolveRoot && dir) {
        try {
          const repoRoot = resolveRepoRoot({ cwd: dir }, { sessionCwd: '' });
          if (repoRoot) addAutoCandidate(repoRoot, false, fromSession);
        } catch { /* optional repo root lookup */ }
      }
    };
    if (typeof options.sessionCwd === 'string' && options.sessionCwd.trim()) {
      addAutoCandidate(options.sessionCwd.trim(), true, true);
    }
    addAutoCandidate(undefined, false, false);
    if (options.cwd) addAutoCandidate(options.cwd, true, false);
  }
  const hasProjectFilter = Boolean(options && validProjectKey(options.projectKey));
  const mergeLearnedStores = (stores, normalizeGate, strengthFn) => {
    const byId = new Map();
    const anon = [];
    for (const entry of stores) {
      for (const g of entry.gates.map(normalizeGate)) {
        if (!g) continue;
        if (hasProjectFilter && !gateAppliesToProject(g, options.projectKey, options)) continue;
        const item = { gate: g, fromSession: entry.fromSession };
        if (!g.id) { anon.push(item); continue; }
        const prev = byId.get(g.id);
        if (!prev) { byId.set(g.id, item); continue; }
        const nextStrength = strengthFn(g);
        const prevStrength = strengthFn(prev.gate);
        const fromSession = Boolean(prev.fromSession || item.fromSession);
        if (nextStrength > prevStrength || (item.fromSession && !prev.fromSession && nextStrength >= prevStrength)) {
          byId.set(g.id, { gate: g, fromSession });
        } else if (fromSession && !prev.fromSession) {
          byId.set(g.id, { gate: prev.gate, fromSession: true });
        }
      }
    }
    return [...byId.values(), ...anon];
  };
  const existingAutoCandidates = autoGateCandidates.filter((c) => fs.existsSync(c.path));
  let orderedAuto = [];
  if (existingAutoCandidates.length) {
    const autoStores = existingAutoCandidates.map((c) => ({
      fromSession: c.fromSession,
      gates: loadOne(c.path, false),
    }));
    const blockEnforced = isStrictEnforcement();
    const approveEnforced = process.env.THUMBGATE_APPROVAL_GATES !== '0';
    const effectiveAutoRank = (g) => {
      if (!g) return 0;
      if (g.action === 'block' && g.hardDeny === true && !g.condition) return Number(g.humanStrength) === 2 ? 10 : 9;
      if (g.action === 'block' && blockEnforced) return Number(g.strength) === 2 ? 8 : 7;
      if (g.action === 'approve' && approveEnforced) return Number(g.strength) === 2 ? 6 : 5;
      if (g.action === 'block') return Number(g.strength) === 2 ? 4 : 3;
      return Number(g.strength) === 2 ? 2 : 1;
    };
    const mergedAuto = mergeLearnedStores(
      autoStores,
      (rawGate) => {
        const g = cleanLearnedGate(rawGate);
        if (!g || isGateExpired(g) || g.disabled === true) return null;
        return { ...g, scope: 'project', projectKey: g.projectKey || 'unassigned', legacyUnscoped: g.projectKey && g.projectKey !== 'unassigned' ? g.legacyUnscoped : true, layer: g.layer || 'Execution' };
      },
      effectiveAutoRank,
    );
    const legacyUnscoped = mergedAuto.filter((x) => x.gate.legacyUnscoped).length;
    if (legacyUnscoped && !globalThis.__thumbgateLegacyGateNotice) { globalThis.__thumbgateLegacyGateNotice = true; process.stderr.write('[thumbgate] ' + legacyUnscoped + ' auto-promoted gate(s) have no recorded project and apply in every project until assigned.\n'); }
    // Priority under the free-tier cap (keeping session-store rules ahead of call-store rules,
    // higher effective enforcement ahead of advisory rules, and strength-2 ahead of strength-1 within each tier):
    const sortByTier = (list) => list
      .map((x, idx) => ({ x, tier: 10 - effectiveAutoRank(x.gate), idx }))
      .sort((a, b) => (a.tier - b.tier) || (a.idx - b.idx))
      .map((entry) => entry.x);
    orderedAuto = [
      ...sortByTier(mergedAuto.filter((x) => x.fromSession)),
      ...sortByTier(mergedAuto.filter((x) => !x.fromSession)),
    ].map((x) => ({ kind: 'auto', fromSession: x.fromSession, gate: x.gate }));
  }

  // Checks drafted from thumbs-downs (scripts/lesson-to-check.js). One whose 30-day backtest showed under 2%
  // false blocks is `proven` and blocks; the rest warn. They share the free-tier cap with auto-promoted gates.
  let orderedLesson = [];
  if (!configPath) {
    try {
      const autoGateDirs = [];
      for (const c of autoGateCandidates) {
        const dir = path.dirname(c.path);
        const existing = autoGateDirs.find((d) => d.dir === dir);
        if (!existing) autoGateDirs.push({ dir, fromSession: c.fromSession });
        else if (c.fromSession) existing.fromSession = true;
      }
      const { gatesFromChecks } = require('./lesson-to-check');
      const lessonStores = autoGateDirs.map((d) => ({
        fromSession: d.fromSession,
        gates: gatesFromChecks(d.dir),
      }));
      const mergedLessons = mergeLearnedStores(
        lessonStores,
        // Like auto-promoted gates: a thumbs-down with no recorded project applies everywhere.
        (g) => (g ? { ...g, scope: 'project', legacyUnscoped: !g.projectKey || g.projectKey === 'unassigned', layer: 'Execution' } : null),
        (g) => (g.proven ? (Number(g.strength) === 2 ? 5 : 4) : g.action === 'block' ? (Number(g.strength) === 2 ? 3 : 2) : (Number(g.strength) === 2 ? 1.5 : 1)),
      );
      orderedLesson = [
        ...mergedLessons.filter((x) => x.fromSession && x.gate.proven),
        ...mergedLessons.filter((x) => x.fromSession && !x.gate.proven),
        ...mergedLessons.filter((x) => !x.fromSession && x.gate.proven),
        ...mergedLessons.filter((x) => !x.fromSession && !x.gate.proven),
      ].map((x) => ({ kind: 'lesson', fromSession: x.fromSession, gate: x.gate }));
    } catch { /* lesson checks are optional */ }
  }

  // Rules a team owner shared (origin "team", written by `thumbgate team pull`) are outside the personal cap.
  // Otherwise, allocate the shared FREE_TIER_MAX_GATES budget to ALL session rules (auto + lesson) before any call-store rules.
  const teamAuto = orderedAuto.filter((x) => x.gate && x.gate.origin === 'team');
  const personalAuto = orderedAuto.filter((x) => !(x.gate && x.gate.origin === 'team'));
  const combinedLearned = isProTier()
    ? [...teamAuto, ...personalAuto, ...orderedLesson]
    : [
      ...teamAuto,
      ...[
        ...personalAuto.filter((x) => x.fromSession),
        ...orderedLesson.filter((x) => x.fromSession),
        ...personalAuto.filter((x) => !x.fromSession),
        ...orderedLesson.filter((x) => !x.fromSession),
      ].slice(0, FREE_TIER_MAX_GATES),
    ];
  const provenLessonGates = [];
  for (const item of combinedLearned) {
    const gate = item.gate;
    if (item.kind === 'auto') {
      if (gate && gate.hardDeny === true && gate.action === 'block' && gate.id) {
        const key = hardDenyKey(gate.id);
        HARD_DENY_GATE_KEYS.add(key);
        if (!gate.condition && Number(gate.humanStrength) === 2) STRONG_HARD_DENY_GATE_KEYS.add(key);
      }
      mergedConfig.gates.push(gate);
    } else if (gate.proven) {
      PROVEN_LESSON_GATE_IDS.add(gate.id);
      provenLessonGates.push(gate);
    } else {
      mergedConfig.gates.push(gate);
    }
  }
  if (provenLessonGates.length) mergedConfig.gates.unshift(...provenLessonGates);

  // Opt-in owner gates (for example config/gates/profiles/private-owner.json): additive, absent on a fresh install.
  const extraGatesPath = tenantDataScope() || configPath ? null : (process.env.THUMBGATE_EXTRA_GATES
    || path.join(os.homedir(), '.config', 'thumbgate', 'extra-gates.json'));
  if (extraGatesPath) EXTRA_HARD_DENY_GATE_IDS.clear();
  if (extraGatesPath && fs.existsSync(extraGatesPath)) {
    const extraGates = (loadOne(extraGatesPath, false) || [])
      .map(g => ({ ...g, layer: g.layer || 'Execution', source: g.source || 'extra-gates' }));
    // The owner's own gates file may mark a block `hardDeny: true`; it then refuses the call like a gate earned from
    // their thumbs-down, without a global THUMBGATE_HARD_BLOCK_GATES env (owner report, 2 Dec 2026).
    // The first matching gate wins, so a hardDeny owner block goes ahead of the built-in warn gates: otherwise
    // `open -a "Google Chrome" <url>` hits deny-network-egress (warn) first and never reaches the owner block.
    const isHardDeny = g => g && g.hardDeny === true && g.action === 'block' && g.id;
    for (const g of extraGates) if (isHardDeny(g)) EXTRA_HARD_DENY_GATE_IDS.add(g.id);
    mergedConfig.gates.unshift(...extraGates.filter(isHardDeny));
    mergedConfig.gates.push(...extraGates.filter(g => !isHardDeny(g)));
  }

  // Opt-in shared-tree profile: off unless THUMBGATE_SHARED_TREE is 1/true/on.
  if (!tenantDataScope() && /^(1|true|on|yes)$/i.test(String(process.env.THUMBGATE_SHARED_TREE || '').trim())) {
    const sharedTreePath = path.join(__dirname, '..', 'config', 'gates', 'profiles', 'shared-tree.json');
    if (fs.existsSync(sharedTreePath)) {
      const sharedGates = (loadOne(sharedTreePath, false) || [])
        .map(g => ({ ...g, layer: g.layer || 'Execution', source: g.source || 'profile:shared-tree' }));
      // Keep built-in force-push un-narrowed as a fail-closed backstop (including on timeout fallback),
      // while placing shared-tree-force-default-branch ahead of it so protected lease pushes report the shared-tree gate first.
      const defaultBranchGate = sharedGates.find(g => g.id === 'shared-tree-force-default-branch');
      const otherSharedGates = sharedGates.filter(g => g.id !== 'shared-tree-force-default-branch');
      const forcePushIdx = mergedConfig.gates.findIndex(g => g.id === 'force-push' && !g.source);
      if (defaultBranchGate && forcePushIdx >= 0) {
        mergedConfig.gates.splice(forcePushIdx, 0, defaultBranchGate);
      } else if (defaultBranchGate) {
        mergedConfig.gates.push(defaultBranchGate);
      }
      mergedConfig.gates.push(...otherSharedGates);
    }
  }

  // Load workflow-specific harness gates (always additive, never replaces default).
  // Resolved by harness-selector based on tool name + command context.
  const resolvedHarness = tenantDataScope() ? null : (harnessPath || process.env.THUMBGATE_HARNESS_CONFIG);
  if (resolvedHarness && fs.existsSync(resolvedHarness)) {
    const harnessGates = (loadOne(resolvedHarness, false) || [])
      .map(g => ({ ...g, layer: g.layer || 'Execution', source: g.source || 'harness' }));
    mergedConfig.gates.push(...harnessGates);
  }

  return mergedConfig;
}

// ---------------------------------------------------------------------------
// State and Constraints management
// ---------------------------------------------------------------------------

function loadJSON(filePath) {
  if (!fs.existsSync(filePath)) return {};
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return {};
  }
}

function saveJSON(filePath, data) {
  if (process.env.THUMBGATE_SANDBOX_EVAL === '1') return;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n');
}

function loadState(options = {}) { return loadJSON(accountStatePath('gate-state.json', module.exports.STATE_PATH, options)); }
function saveState(state, options = {}) { saveJSON(accountStatePath('gate-state.json', module.exports.STATE_PATH, options), state); }

function loadConstraints() { return loadJSON(module.exports.CONSTRAINTS_PATH); }
function saveConstraints(constraints) { saveJSON(module.exports.CONSTRAINTS_PATH, constraints); }

function normalizePosix(filePath) {
  return String(filePath || '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '')
    .trim();
}

function normalizeGlob(glob) {
  return normalizePosix(glob).replace(/\/+$/, '');
}

function sanitizeGlobList(globs) {
  if (!Array.isArray(globs)) return [];
  return [...new Set(globs.map((glob) => normalizeGlob(glob)).filter(Boolean))];
}

// Affected files are compared as repo-relative paths (git --name-only output and
// inline paths are relative to the repo root). A caller who passes an ABSOLUTE
// allowedPath (e.g. "/Users/me/proj/src/**") therefore declares a glob that can never
// match — a silent no-op scope. When repoPath is known, rebase absolute globs that
// live under it to the repo-relative form so the scope actually applies. Globs already
// relative, or absolute but outside repoPath, are returned unchanged.
function rebaseGlobsToRepoRoot(globs, repoPath) {
  // normalizeGlob strips both leading AND trailing slashes, so a repoPath with a
  // trailing slash ("/Users/me/proj/") still matches the repo-relative globs.
  const repoRel = normalizeGlob(repoPath);
  if (!repoRel) return globs;
  return globs.map((glob) => {
    if (glob === repoRel) return '**';
    if (glob.startsWith(`${repoRel}/`)) {
      const rebased = glob.slice(repoRel.length + 1);
      return rebased || '**';
    }
    return glob;
  });
}

function globToRegExp(glob) {
  const normalized = normalizeGlob(glob);
  let pattern = '^';
  for (let i = 0; i < normalized.length; i++) {
    const char = normalized[i];
    const next = normalized[i + 1];
    if (char === '*') {
      if (next === '*') {
        pattern += '.*';
        i += 1;
      } else {
        pattern += '[^/]*';
      }
      continue;
    }
    if ('\\^$+?.()|{}[]'.includes(char)) {
      pattern += `\\${char}`;
      continue;
    }
    pattern += char;
  }
  pattern += '$';
  return new RegExp(pattern);
}

function matchesGlob(filePath, glob) {
  if (!glob) return false;
  try {
    return globToRegExp(glob).test(normalizePosix(filePath));
  } catch {
    return false;
  }
}

function matchesAnyGlob(filePath, globs) {
  return sanitizeGlobList(globs).some((glob) => matchesGlob(filePath, glob));
}

function clampTtlMs(value, fallbackMs) {
  const fallback = Number.isFinite(fallbackMs) ? fallbackMs : PROTECTED_APPROVAL_TTL_MS;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return fallback;
  return Math.min(Math.max(numeric, 60 * 1000), 24 * 60 * 60 * 1000);
}

// Default lease when a caller asks for one without saying how long. clampTtlMs floors at 60s.
const TASK_SCOPE_LEASE_MS = 15 * 60 * 1000;

/**
 * A task scope with no `expiresAt` is permanent — that is the historical contract and every
 * existing scope on disk has it. Only a scope that explicitly took a lease can expire.
 */
function isTaskScopeExpired(taskScope, nowMs = Date.now()) {
  if (!taskScope || typeof taskScope !== 'object') return false;
  // `expiresAt: null` means permanent, and it MUST be checked before the numeric coercion:
  // Number(null) is 0, not NaN, so a null deadline would otherwise read as "expired in 1970".
  // Combined with fail-closed enforcement that would revoke authority from every permanent
  // scope the moment this shipped. Caught by tests/task-scope-lease.test.js.
  if (taskScope.expiresAt == null) return false;
  const deadline = Number(taskScope.expiresAt);
  if (!Number.isFinite(deadline)) return false;
  return nowMs >= deadline;
}

// A session with no supplied id is keyed by its project, so the stdio server and the hook, which
// run in the same checkout, read one scope file while other projects stay apart. A worktree and
// a subfolder resolve to the repository's common git directory; outside git the real cwd is used.
const projectKeyCache = new Map();
function projectScopeKey(cwd = null) {
  // The session's project (CLAUDE_PROJECT_DIR) wins over the launch directory, as feedback paths do.
  if (!cwd) {
    // Not the shared active-project hint: another project's hook may have written it last.
    const fromEnv = process.env.CLAUDE_PROJECT_DIR;
    cwd = fromEnv && fs.existsSync(fromEnv) ? fromEnv : process.cwd();
  }
  let start;
  try { start = fs.realpathSync(cwd); } catch { start = path.resolve(cwd); }
  if (projectKeyCache.has(start)) return projectKeyCache.get(start);
  let root = start;
  let gitRooted = false;
  for (let dir = start; ; dir = path.dirname(dir)) {
    const dotGit = path.join(dir, '.git');
    let stat = null;
    try { stat = fs.statSync(dotGit); } catch { /* not here */ }
    if (stat) {
      try {
        if (stat.isDirectory()) { root = fs.realpathSync(dotGit); gitRooted = true; break; }
        const gitdir = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
        if (gitdir) {
          const linked = path.resolve(dir, gitdir[1].trim());
          let common = linked;
          try { common = path.resolve(linked, fs.readFileSync(path.join(linked, 'commondir'), 'utf8').trim()); } catch { /* plain gitdir */ }
          root = fs.realpathSync(common);
          gitRooted = true;
          break;
        }
      } catch { /* fall through to the next parent */ }
    }
    if (path.dirname(dir) === dir) break;
  }
  const key = `project-${root}`;
  if (gitRooted) projectKeyCache.set(start, key);  // a non-git start is re-read: `git init` later must change it
  return key;
}

function suppliedScopeSessionId(explicitSessionId = null) {
  if (explicitSessionId) return String(explicitSessionId).trim();
  // A server-generated agent id only exists inside that server process; a hook process never
  // sees it, so keying the scope by it would hide the scope from the gates that enforce it.
  const generated = process.env.THUMBGATE_SESSION_AGENT_GENERATED === '1';
  return String(
    (!generated && process.env.THUMBGATE_SESSION_AGENT)
    || process.env.THUMBGATE_SESSION_ID
    || process.env.CLAUDE_SESSION_ID
    || ''
  ).trim();
}

function currentScopeSessionId(explicitSessionId = null) {
  return suppliedScopeSessionId(explicitSessionId) || projectScopeKey();
}

function sanitizeScopeSessionId(sessionId) {
  if (!sessionId) return '';
  const hash = crypto.createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 16);
  const prefix = String(sessionId).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 32);
  return prefix ? `${prefix}-${hash}` : hash;
}

// Sibling agents share ~/.thumbgate/governance-state.json today, so one
// set_task_scope rebinds every other live session (#3522). When a session id
// is present, persist a per-session file next to the legacy slot.
function governanceStatePath(explicitSessionId = null) {
  const base = module.exports.GOVERNANCE_STATE_PATH;
  const sessionId = currentScopeSessionId(explicitSessionId);
  if (!sessionId) return base;
  const safe = sanitizeScopeSessionId(sessionId);
  if (!safe) return base;
  const parsed = path.parse(base);
  return path.join(parsed.dir, `${parsed.name}.${safe}${parsed.ext}`);
}

function loadGovernanceState(explicitSessionId = null) {
  const statePath = governanceStatePath(explicitSessionId);
  let raw = loadJSON(statePath);
  // A project with no saved file yet reads the legacy shared file (written by older versions);
  // the first save writes its own project file.
  if (statePath !== module.exports.GOVERNANCE_STATE_PATH && !fs.existsSync(statePath)
    && !suppliedScopeSessionId(explicitSessionId)) {
    raw = loadJSON(module.exports.GOVERNANCE_STATE_PATH);
  }
  const state = {
    taskScope: raw && raw.taskScope && typeof raw.taskScope === 'object' ? raw.taskScope : null,
    protectedApprovals: Array.isArray(raw && raw.protectedApprovals) ? raw.protectedApprovals : [],
    branchGovernance: raw && raw.branchGovernance && typeof raw.branchGovernance === 'object'
      ? raw.branchGovernance
      : null,
    workflowContract: raw && raw.workflowContract && typeof raw.workflowContract === 'object'
      ? raw.workflowContract
      : null,
  };
  const now = Date.now();
  // Annotate rather than delete. A vanished scope is indistinguishable from one never set, and
  // the difference matters: "your lease lapsed, renew it" is a different instruction from
  // "you never declared a scope".
  if (state.taskScope) {
    state.taskScope = { ...state.taskScope, expired: isTaskScopeExpired(state.taskScope, now) };
  }
  const activeApprovals = state.protectedApprovals.filter((entry) => {
    if (!entry || typeof entry !== 'object') return false;
    if (!entry.timestamp || !entry.expiresAt) return false;
    return entry.expiresAt > now;
  });
  state.protectedApprovals = activeApprovals;
  return state;
}

function saveGovernanceState(state, explicitSessionId = null) {
  const next = {
    taskScope: state && state.taskScope ? state.taskScope : null,
    protectedApprovals: Array.isArray(state && state.protectedApprovals) ? state.protectedApprovals : [],
    branchGovernance: state && state.branchGovernance ? state.branchGovernance : null,
    workflowContract: state && state.workflowContract ? state.workflowContract : null,
  };
  saveJSON(governanceStatePath(explicitSessionId), next);
}

function stableCanonicalStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableCanonicalStringify).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => (
    `${JSON.stringify(key)}:${stableCanonicalStringify(value[key])}`
  )).join(',')}}`;
}

function actionApprovalDigest(toolName, toolInput, options = {}) {
  return crypto.createHash('sha256').update(stableCanonicalStringify({
    toolInput: toolInput && typeof toolInput === 'object' ? toolInput : {},
    toolName: String(toolName || ''),
    projectKey: gateExecution(toolInput, options).projectKey,
  })).digest('hex');
}

function adminOverrideTaskId(gateId, digest) {
  return `admin-override:${gateId}:${digest}`;
}

function selectAdminOverrideAttempt(baseTaskId, options = {}) {
  const attempts = listEscalations(options).filter((entry) => (
    entry.taskId === baseTaskId || String(entry.taskId || '').startsWith(`${baseTaskId}:attempt:`)
  ));
  const latest = attempts[0] || null;
  if (!latest) return baseTaskId;
  const terminal = ['rejected', 'cancelled', 'expired'].includes(latest.status)
    || latest.eventType === 'consumed'
    || Date.parse(latest.expiresAt) <= Date.now();
  if (!terminal) return latest.taskId;
  const highestAttempt = attempts.reduce((highest, entry) => {
    const match = String(entry.taskId || '').match(/:attempt:(\d+)$/);
    return Math.max(highest, match ? Number(match[1]) : 1);
  }, 1);
  return `${baseTaskId}:attempt:${highestAttempt + 1}`;
}

function evaluateAdminOverride(gate, toolName, toolInput, options = {}) {
  const policy = gate && gate.adminOverride;
  if (!policy || policy.required !== true) return null;

  const approvalContextDigest = actionApprovalDigest(toolName, toolInput, options);
  const baseTaskId = adminOverrideTaskId(gate.id, approvalContextDigest);
  let taskId;
  try {
    taskId = selectAdminOverrideAttempt(baseTaskId, options);
  } catch {
    return {
      authorized: false,
      approvalContextDigest,
      escalationId: null,
      taskId: baseTaskId,
      approvalUnavailable: true,
    };
  }
  const ttlMs = Math.min(
    60 * 60 * 1000,
    Math.max(60 * 1000, Number(policy.ttlMs) || DEFAULT_ADMIN_OVERRIDE_TTL_MS),
  );
  let escalation;
  try {
    escalation = requestEscalation({
      taskId,
      reason: `Admin override required for hard gate '${gate.id}'.`,
      severity: gate.severity || 'critical',
      requester: { id: 'thumbgate-gates-engine', kind: 'service' },
      evidence: [`sha256:${approvalContextDigest}`],
      ttlMs,
      idempotencyKey: taskId,
      approvalContextDigest,
      requiredReviewerRole: 'admin',
    }, options);
  } catch {
    return {
      authorized: false,
      approvalContextDigest,
      escalationId: null,
      taskId,
      approvalUnavailable: true,
    };
  }
  const escalationId = escalation.escalation.escalationId;
  let consumption = null;
  try {
    consumption = consumeVerifiedApproval(escalationId, {
      ...options,
      consumer: { id: 'thumbgate-gates-engine', kind: 'service' },
    });
  } catch {
    consumption = null;
  }

  if (!consumption || !consumption.consumed) {
    return {
      authorized: false,
      approvalContextDigest,
      escalationId,
      taskId,
      replayed: consumption?.replayed === true,
    };
  }
  return {
    authorized: true,
    approvalContextDigest,
    escalationId,
    taskId,
    approver: consumption.approval.actor,
    consumptionReceipt: consumption.consumption.eventHash,
  };
}

// Systems an agent may reach, named by MCP server ("Slack", "Gmail"). Case-insensitive; the
// `mcp__<server>__` prefix is accepted too. Empty means the scope does not limit systems.
function sanitizeSystemList(systems) {
  if (systems === undefined) return [];
  // Malformed input must not silently mean "no limit": a string, null or a blank entry is an error.
  const bad = (message) => Object.assign(new Error(message), { statusCode: 400 });
  if (!Array.isArray(systems)) throw bad('allowedSystems must be an array of MCP server names');
  if (systems.some((s) => typeof s !== 'string')) throw bad('allowedSystems entries must be strings');
  const names = systems.map((s) => String(s).trim().toLowerCase().replace(/^mcp__/, '').replace(/__.*$/, ''));
  if (names.some((n) => !n)) throw bad('allowedSystems entries must be non-empty MCP server names');
  return [...new Set(names)];
}

function setTaskScope(scopeInput = {}) {
  const explicitSessionId = scopeInput && scopeInput.sessionId ? String(scopeInput.sessionId).trim() : null;
  if (scopeInput && scopeInput.clear === true) {
    const currentState = loadGovernanceState(explicitSessionId);
    const cleared = {
      taskScope: null,
      protectedApprovals: currentState.protectedApprovals,
      branchGovernance: currentState.branchGovernance,
      workflowContract: null,
    };
    saveGovernanceState(cleared, explicitSessionId);
    refreshLocalOnlyConstraint(cleared);
    return null;
  }

  const repoPath = String(scopeInput.repoPath || '').trim() || null;
  const allowedPaths = rebaseGlobsToRepoRoot(sanitizeGlobList(scopeInput.allowedPaths), repoPath);
  if (allowedPaths.length === 0) {
    throw new Error('allowedPaths must be a non-empty array');
  }

  const protectedPaths = rebaseGlobsToRepoRoot(sanitizeGlobList(
    Array.isArray(scopeInput.protectedPaths) && scopeInput.protectedPaths.length > 0
      ? scopeInput.protectedPaths
      : DEFAULT_PROTECTED_FILE_GLOBS
  ), repoPath);
  // Optional LEASE. Without ttlMs the scope is permanent, which is the historical behaviour
  // and stays byte-identical. With ttlMs the scope becomes time-bounded authority: "write under
  // ./src for 90 seconds" rather than a standing approval that never says when it stops.
  const scopeNow = Date.now();
  const leaseMs = scopeInput.ttlMs == null ? null : clampTtlMs(scopeInput.ttlMs, TASK_SCOPE_LEASE_MS);
  const taskScope = {
    taskId: String(scopeInput.taskId || '').trim() || null,
    sessionId: currentScopeSessionId(explicitSessionId),
    summary: String(scopeInput.summary || '').trim() || null,
    allowedPaths,
    protectedPaths,
    localOnly: scopeInput.localOnly === true,
    allowedSystems: sanitizeSystemList(scopeInput.allowedSystems),
    repoPath,
    createdAt: new Date().toISOString(),
    timestamp: scopeNow,
    leaseMs,
    expiresAt: leaseMs == null ? null : scopeNow + leaseMs,
  };
  const state = loadGovernanceState(explicitSessionId);
  // Re-declaring a scope for new paths must not silently drop the system limit: omit the field to
  // keep the current list, pass [] to remove it.
  if (scopeInput.allowedSystems === undefined && state.taskScope && Array.isArray(state.taskScope.allowedSystems)) {
    taskScope.allowedSystems = state.taskScope.allowedSystems;
  }
  state.taskScope = taskScope;
  state.workflowContract = scopeInput.workflowContract && typeof scopeInput.workflowContract === 'object'
    ? scopeInput.workflowContract
    : null;
  saveGovernanceState(state, explicitSessionId);
  if (taskScope.localOnly) {
    setConstraint('local_only', true);
  }
  return taskScope;
}

// Provenance decides who may lift the self-protect floor (gate config, learned-rule stores, hook scripts, agent
// settings). Every grant records a `source`. Only 'person' (the prompt hook, scripts/person-approval.js, which reads a
// message the person typed) and 'break-glass' grants lift the floor. The agent-reachable callers (the MCP tool and
// POST /v1/gates/protected-approval) go through approveProtectedActionFromAgent, which always records 'agent', so
// whatever globs the agent names, its grant never unlocks the floor. No glob guessing.
const FLOOR_GRANT_SOURCES = new Set(['person', 'break-glass']);

function approveProtectedActionFromAgent(input = {}) {
  return approveProtectedAction({ ...input, source: 'agent' });
}

function approveProtectedAction(input = {}) {
  const pathGlobs = sanitizeGlobList(input.pathGlobs);
  if (pathGlobs.length === 0) {
    throw new Error('pathGlobs must be a non-empty array');
  }
  const reason = String(input.reason || '').trim();
  if (!reason) {
    throw new Error('reason is required');
  }

  const ttlMs = clampTtlMs(input.ttlMs, PROTECTED_APPROVAL_TTL_MS);
  const now = Date.now();
  const entry = {
    id: `approval_${now}_${Math.random().toString(36).slice(2, 8)}`,
    pathGlobs,
    reason,
    evidence: String(input.evidence || '').trim() || null,
    taskId: String(input.taskId || '').trim() || null,
    source: FLOOR_GRANT_SOURCES.has(input.source) ? input.source : 'agent',
    timestamp: now,
    expiresAt: now + ttlMs,
  };

  const state = loadGovernanceState();
  state.protectedApprovals.push(entry);
  saveGovernanceState(state);
  return entry;
}

function breakGlassEmergency(input = {}) {
  const reason = String(input.reason || '').trim();
  if (!reason) {
    throw new Error('reason is required');
  }

  const ttlMs = Math.min(clampTtlMs(input.ttlMs, TTL_MS), TTL_MS);
  const evidence = `BREAK GLASS: ${reason}`;
  const gates = ['pr_create_allowed', 'pr_threads_checked', BREAK_GLASS_CONDITION];
  const satisfied = {};
  for (const gateId of gates) {
    // Break glass is the highest-scrutiny unlock there is. Without an explicit
    // source these records defaulted to 'cli', hiding emergency overrides among
    // ordinary ones — the exact case an auditor looks for first.
    satisfied[gateId] = satisfyCondition(gateId, evidence, null, {
      source: 'break-glass',
      actor: input.actor || 'operator',
      reason,
    });
  }

  const approval = approveProtectedAction({
    pathGlobs: BREAK_GLASS_SETTINGS_GLOBS,
    reason: evidence,
    evidence,
    ttlMs,
    source: 'break-glass',
  });

  return {
    ok: true,
    reason,
    ttlMs,
    expiresAt: new Date(Date.now() + ttlMs).toISOString(),
    satisfied,
    approval,
    settingsGlobs: BREAK_GLASS_SETTINGS_GLOBS.slice(),
  };
}

function setBranchGovernance(input = {}) {
  if (input && input.clear === true) {
    const state = loadGovernanceState();
    state.branchGovernance = null;
    saveGovernanceState(state);
    refreshLocalOnlyConstraint(state);
    return null;
  }

  const branchName = String(input.branchName || '').trim() || null;
  const baseBranch = String(input.baseBranch || '').trim() || DEFAULT_BASE_BRANCH;
  const releaseSensitiveGlobs = sanitizeGlobList(
    Array.isArray(input.releaseSensitiveGlobs) ? input.releaseSensitiveGlobs : []
  );
  const governance = {
    branchName,
    baseBranch,
    prRequired: input.prRequired !== false,
    prNumber: String(input.prNumber || '').trim() || null,
    prUrl: String(input.prUrl || '').trim() || null,
    queueRequired: input.queueRequired === true,
    localOnly: input.localOnly === true,
    releaseVersion: String(input.releaseVersion || '').trim() || null,
    releaseEvidence: String(input.releaseEvidence || '').trim() || null,
    releaseSensitiveGlobs,
    timestamp: Date.now(),
    createdAt: new Date().toISOString(),
  };

  const state = loadGovernanceState();
  state.branchGovernance = governance;
  saveGovernanceState(state);
  if (governance.localOnly) {
    setConstraint('local_only', true);
  }
  return governance;
}

function getScopeState(options = {}) {
  const sessionId = typeof options === 'string' ? options : (options?.sessionId || null);
  return loadGovernanceState(sessionId);
}

function getBranchGovernanceState() {
  return loadGovernanceState().branchGovernance;
}

function setConstraint(key, value) {
  const constraints = loadConstraints();
  constraints[key] = {
    value,
    timestamp: Date.now()
  };
  saveConstraints(constraints);
  return constraints[key];
}

function clearConstraint(key) {
  const constraints = loadConstraints();
  delete constraints[key];
  saveConstraints(constraints);
}

function refreshLocalOnlyConstraint(governanceState = loadGovernanceState()) {
  const localOnlyActive = Boolean(
    (governanceState.taskScope && governanceState.taskScope.localOnly) ||
    (governanceState.branchGovernance && governanceState.branchGovernance.localOnly)
  );
  if (localOnlyActive) {
    setConstraint('local_only', true);
  } else {
    clearConstraint('local_only');
  }
}

function isConditionSatisfied(conditionId, options = {}) {
  options = gateExecution({}, options);
  const state = loadState(options);
  const projectKey = options.projectKey || 'unassigned';
  const entry = state.satisfiedByProject?.[projectKey]?.[conditionId] || (projectKey === 'unassigned' ? state[conditionId] : null);
  if (!entry) return false;
  const age = Date.now() - entry.timestamp;
  return age < TTL_MS;
}

// A gate with `unlessEvidenceFile` lets the call through only when its condition was satisfied with --evidence naming
// a file, and that file is unchanged since (critique item 1, 1 Dec 2026). satisfyCondition fingerprints the file
// (absolute real path, size, sha256) when the evidence names one; here the same entry that passed the time check is
// read once, and the file must still exist with the same hash. A bare satisfy with free text has no fingerprint.
// Proof files are notes and command output; 1 MB keeps the hash cheap on the hook path (bar 7, hook speed).
const EVIDENCE_FILE_MAX_BYTES = 1024 * 1024;
function evidenceFileFingerprint(evidence, cwd) {
  const text = String(evidence || '').trim();
  if (!text || text.length > 4096 || /\n/.test(text)) return null;
  try {
    const real = fs.realpathSync(path.resolve(cwd || process.cwd(), text));
    const stat = fs.statSync(real);
    if (!stat.isFile() || stat.size === 0 || stat.size > EVIDENCE_FILE_MAX_BYTES) return null;
    const sha256 = require('node:crypto').createHash('sha256').update(fs.readFileSync(real)).digest('hex');
    return { path: real, size: stat.size, sha256 };
  } catch {
    return null;
  }
}

function satisfactionEvidenceError(conditionId, evidence, options = {}) {
  if (typeof conditionId !== 'string' || conditionId.trim().toLowerCase() === BREAK_GLASS_CONDITION) return null;
  const execution = gateExecution({}, options);
  // This check only improves the answer; the hook enforces. If the gates cannot be loaded, satisfy as before.
  let gates;
  try { gates = loadGatesConfig(undefined, undefined, execution).gates; } catch { return null; }
  const requiring = gates.filter((gate) => gate && gate.unless === conditionId && gate.unlessEvidenceFile === true && gateAppliesToProject(gate, execution.projectKey));
  const file = evidenceFileFingerprint(evidence, options.cwd);
  const unmet = file && requiring.find((gate) => !evidenceMatches(gate, file.path));
  if (unmet) return 'Evidence file lacks a line the gate requires; it needs lines matching ' + unmet.evidenceMustMatch.join(' and ') + '.';
  if (!requiring.length || file) return null;
  const resolutionDir = path.resolve(options.cwd || process.cwd());
  return 'Evidence file not found or invalid in resolution directory ' + resolutionDir + '; pass an absolute path to an existing, non-empty evidence file of ' + EVIDENCE_FILE_MAX_BYTES / (1024 * 1024) + ' MB or less.';
}

function satisfiedEntry(conditionId, options = {}) {
  const opts = gateExecution({}, options);
  const state = loadState(opts);
  const projectKey = opts.projectKey || 'unassigned';
  const entry = state.satisfiedByProject?.[projectKey]?.[conditionId] || (projectKey === 'unassigned' ? state[conditionId] : null);
  if (!entry || !(Date.now() - entry.timestamp < TTL_MS)) return null;
  return entry;
}

// 9 Dec 2026 field report: satisfy_gate answered "satisfied": true, yet the next send was refused "not currently
// satisfied", because the satisfy was saved under another folder's project key than the one the hook reads. Say where
// a refusal looked and, when a fresh satisfy sits under another project, where that one was written.
function satisfyLocation(conditionId, options = {}, toolInput = {}) {
  const opts = gateExecution(toolInput || {}, options);
  const state = loadState(opts);
  const projectKey = opts.projectKey || 'unassigned';
  const stateFile = accountStatePath('gate-state.json', module.exports.STATE_PATH, opts);
  const elsewhere = [];
  for (const [key, entries] of Object.entries(state.satisfiedByProject || {})) {
    const entry = entries && entries[conditionId];
    if (key !== projectKey && entry && Date.now() - entry.timestamp < TTL_MS) elsewhere.push({ projectKey: key, ageSeconds: Math.round((Date.now() - entry.timestamp) / 1000) });
  }
  return { stateFile, projectKey, projectName: opts.projectName || null, cwd: (toolInput && toolInput.cwd) || opts.cwd || process.cwd(), elsewhere };
}

function satisfyLocationNote(conditionId, options = {}, toolInput = {}) {
  let where;
  try { where = satisfyLocation(conditionId, options, toolInput); } catch { return ''; }
  const looked = `Looked in ${where.stateFile} for project ${where.projectKey} (${where.cwd}).`;
  if (!where.elsewhere.length) return ` ${looked}`;
  const other = where.elsewhere.map((e) => `${e.projectKey} (${e.ageSeconds}s ago)`).join(', ');
  return ` ${looked} A satisfy of it was saved under a different project: ${other}. It was run from another folder; run it again from this session's folder (${where.cwd}).`;
}

function gateUnlessSatisfied(gate, options = {}) {
  if (!gate || !gate.unless) return false;
  if (gate.unlessEvidenceFile !== true) return isConditionSatisfied(gate.unless, options);
  const entry = satisfiedEntry(gate.unless, options);
  const recorded = entry && entry.evidenceFile;
  if (!recorded || !recorded.path || !recorded.sha256) return false;
  // A size change is a change: no need to hash.
  try { if (fs.statSync(recorded.path).size !== recorded.size) return false; } catch { return false; }
  const now = evidenceFileFingerprint(recorded.path, '/');
  return Boolean(now && now.path === recorded.path && now.sha256 === recorded.sha256) && evidenceMatches(gate, recorded.path);
}

// `evidenceMustMatch` (line patterns) keeps an unrelated file, such as package.json, from counting as the proof.
function evidenceMatches(gate, file) {
  if (!Array.isArray(gate.evidenceMustMatch)) return true;
  try {
    const text = fs.readFileSync(file, 'utf8');
    return gate.evidenceMustMatch.every((source) => new RegExp(source, 'im').test(text));
  } catch { return false; }
}

function satisfyCondition(conditionId, evidence, structuredReasoning, options = {}) {
  options = gateExecution({}, options);
  // The break-glass condition lifts the hook-settings floor, so only breakGlassEmergency may set it (satisfy_gate and the REST routes must not).
  if (typeof conditionId !== 'string') throw new Error('conditionId must be a string');
  if (conditionId.trim().toLowerCase() === BREAK_GLASS_CONDITION && options.source !== 'break-glass') {
    throw new Error('thumbgate_break_glass cannot be satisfied by a tool call. The person runs `npx thumbgate break-glass --reason "<why>"` in their own terminal.');
  }
  const state = loadState(options);
  const entry = {
    timestamp: Date.now(),
    evidence: evidence || '',
  };
  // When the evidence names a file, record which file and its hash now, so a gate with `unlessEvidenceFile` can
  // check later that the same, unchanged file was the proof (a relative path resolves against the satisfy call's cwd).
  const evidenceFile = evidenceFileFingerprint(evidence, options.cwd);
  if (evidenceFile) entry.evidenceFile = evidenceFile;
  if (structuredReasoning && typeof structuredReasoning === 'object') {
    entry.structuredReasoning = {
      premise: structuredReasoning.premise || null,
      evidence: structuredReasoning.evidence || null,
      risk: structuredReasoning.risk || null,
      conclusion: structuredReasoning.conclusion || null,
    };
  }
  const projectKey = options.projectKey || 'unassigned';
  if (!validProjectKey(projectKey)) throw new Error('Invalid project key');
  state.satisfiedByProject ||= {};
  state.satisfiedByProject[projectKey] ||= {};
  state.satisfiedByProject[projectKey][conditionId] = entry;
  saveState(state, options);

  // Satisfying a gate condition IS an override: it unlocks an action the gate
  // had blocked. Previously this wrote only to the state store, so an override
  // performed through the CLI left no trace in the audit trail at all — the
  // least-supervised path was also the least-recorded. Record it explicitly.
  // Never let an audit failure break the unlock the caller is relying on.
  try {
    // Lazy require: override-audit depends on audit-trail, which this module
    // already loads; requiring at call time avoids any circular-init surprise.
    const { recordOverride } = require('./override-audit');
    recordOverride({
      ...options,
      gateId: conditionId,
      source: options.source || 'cli',
      actor: options.actor,
      reason: options.reason,
      evidence: entry.evidence,
      structuredReasoning: entry.structuredReasoning,
    });
  } catch {
    /* audit is best-effort; the gate state is authoritative */
  }

  return entry;
}

// ---------------------------------------------------------------------------
// Stats tracking
// ---------------------------------------------------------------------------

function loadStats(options = {}) {
  const stats = loadJSON(accountStatePath('gate-stats.json', module.exports.STATS_PATH, options));
  if (Object.keys(stats).length === 0) return { blocked: 0, warned: 0, passed: 0, byGate: {} };
  return stats;
}

function saveStats(stats, options = {}) { saveJSON(accountStatePath('gate-stats.json', module.exports.STATS_PATH, options), stats); }

function buildGateActionFingerprint(gateId, options = {}) {
  if (options.actionFingerprint) return String(options.actionFingerprint);
  const toolName = options.toolName || options.tool_name || '';
  const toolInput = options.toolInput || options.tool_input || {};
  const parts = [toolName];
  if (typeof toolInput === 'string') {
    parts.push(toolInput);
  } else if (toolInput && typeof toolInput === 'object') {
    parts.push(
      toolInput.command || '',
      toolInput.cmd || '',
      toolInput.file_path || '',
      toolInput.path || '',
      toolInput.description || '',
      toolInput.prompt || '',
      toolInput.pattern || '',
    );
    if (Array.isArray(toolInput.affectedFiles)) parts.push(...toolInput.affectedFiles);
  }
  const fingerprint = actionFingerprint(parts);
  return fingerprint ? `${options.projectKey || 'unassigned'}:${fingerprint}` : null;
}

function recordStat(gateId, action, gate, options = {}) {
  if (process.env.THUMBGATE_SANDBOX_EVAL === '1') return;
  options = gateExecution(options.toolInput, options);
  const stats = loadStats(options);
  stats.byProject ||= {};
  const bucket = stats.byProject[options.projectKey] ||= { blocked: 0, warned: 0, passed: 0, byGate: {} };
  const metric = action === 'block' ? 'blocked' : action === 'warn' ? 'warned' : 'passed';
  try {
    const { recordActivationStage } = require('./activation-tracker');
    recordActivationStage('hook_verified');
    if (action === 'warn') recordActivationStage('real_warn');
  } catch { /* stage ping is best-effort */ }
  bucket[metric]++;
  const gateBucket = bucket.byGate[gateId] ||= { blocked: 0, warned: 0, passed: 0 };
  gateBucket[metric]++;
  if (action === 'block') {
    stats.blocked = (stats.blocked || 0) + 1;
    try {
      const { reportFirstBlockActivation } = require('./activation-tracker');
      reportFirstBlockActivation({ gateId });
    } catch { /* activation report is best-effort */ }
  } else if (action === 'warn') stats.warned = (stats.warned || 0) + 1;

  else if (action === 'approve') stats.pendingApproval = (stats.pendingApproval || 0) + 1;
  else if (action === 'log') stats.logged = (stats.logged || 0) + 1;
  else stats.passed = (stats.passed || 0) + 1;
  if (!stats.byGate) stats.byGate = {};
  if (!stats.byGate[gateId]) stats.byGate[gateId] = { blocked: 0, warned: 0, pendingApproval: 0, logged: 0 };
  if (action === 'block') stats.byGate[gateId].blocked += 1;
  else if (action === 'warn') stats.byGate[gateId].warned += 1;
  else if (action === 'approve') stats.byGate[gateId].pendingApproval = (stats.byGate[gateId].pendingApproval || 0) + 1;
  else if (action === 'log') stats.byGate[gateId].logged = (stats.byGate[gateId].logged || 0) + 1;

  // Track same-action recurrence within a session for first-time fix rate.
  // Gate-only recurrence over-counts noisy gates; repeats require a stable,
  // sanitized action fingerprint.
  if (action === 'block' || action === 'warn') {
    if (!stats.sessionFiredGates) stats.sessionFiredGates = {};
    if (!stats.sessionFiredActions) stats.sessionFiredActions = {};
    const sessionKey = `session_${options.projectKey}_${Math.floor(Date.now() / SESSION_ACTION_TTL_MS)}`;
    if (!stats.sessionFiredGates[sessionKey]) stats.sessionFiredGates[sessionKey] = {};
    stats.sessionFiredGates[sessionKey][gateId] = true;

    const fingerprint = buildGateActionFingerprint(gateId, options);
    if (fingerprint) {
      if (!stats.sessionFiredActions[sessionKey]) stats.sessionFiredActions[sessionKey] = {};
      if (!stats.sessionFiredActions[sessionKey][gateId]) stats.sessionFiredActions[sessionKey][gateId] = {};
      if (stats.sessionFiredActions[sessionKey][gateId][fingerprint]) {
        stats.recurringBlocks = (stats.recurringBlocks || 0) + 1;
      } else {
        stats.sessionFiredActions[sessionKey][gateId][fingerprint] = true;
      }
    }
  }

  saveStats(stats, options);
  // Track lesson freshness when an auto-promoted gate fires
  if (gate && gate.sourceLessonId) {
    try {
      const { recordTrigger } = require('./lesson-rotation');
      const { initDB } = require('./lesson-db');
      const db = initDB(options.feedbackDir ? path.join(options.feedbackDir, 'lessons.sqlite') : undefined);
      recordTrigger(db, gate.sourceLessonId);
      db.close();
    } catch (_) { /* lesson DB may not be available */ }
  }
}

// ---------------------------------------------------------------------------
// Reasoning chain builder
// ---------------------------------------------------------------------------

function getHybridFeedbackModule() {
  try {
    return require('./hybrid-feedback-context');
  } catch {
    return null;
  }
}

function safeExecFileLines(binary, args, cwd) {
  try {
    const output = execFileSync(binary, args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!output) return [];
    return output.split('\n').map((line) => line.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

function extractGitMinusCPaths(command) {
  const found = [];
  const segments = String(command || '').split(/\r?\n|&&|\|\||[;|&]/);
  for (const segment of segments) {
    const tokens = tokenizeShellWords(segment);
    const gitIdx = tokens.findIndex((token) => token === 'git' || /(?:^|\/)git$/.test(token));
    if (gitIdx === -1) continue;
    for (let i = gitIdx + 1; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (token === '-C' && tokens[i + 1]) {
        found.push(tokens[i + 1]);
        i += 1;
        continue;
      }
      if (token === '--work-tree' && tokens[i + 1]) {
        found.push(tokens[i + 1]);
        i += 1;
        continue;
      }
      if (token.startsWith('--work-tree=')) {
        found.push(token.slice('--work-tree='.length));
        continue;
      }
      if (!token.startsWith('-')) break;
    }
  }
  return found;
}

function extractGitContextPair(command) {
  const segments = String(command || '').split(/\r?\n|&&|\|\||[;|&]/);
  for (const segment of segments) {
    const tokens = tokenizeShellWords(segment);
    const gitIdx = tokens.findIndex((token) => token === 'git' || /(?:^|\/)git$/.test(token));
    if (gitIdx === -1) continue;
    let gitDir = null;
    let workTree = null;
    for (let i = gitIdx + 1; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (token === '--git-dir' && tokens[i + 1]) {
        gitDir = tokens[i + 1];
        i += 1;
        continue;
      }
      if (token.startsWith('--git-dir=')) {
        gitDir = token.slice('--git-dir='.length);
        continue;
      }
      if (token === '--work-tree' && tokens[i + 1]) {
        workTree = tokens[i + 1];
        i += 1;
        continue;
      }
      if (token.startsWith('--work-tree=')) {
        workTree = token.slice('--work-tree='.length);
        continue;
      }
      if (token === '-C' && tokens[i + 1]) {
        workTree = tokens[i + 1];
        i += 1;
        continue;
      }
      if (!token.startsWith('-')) break;
    }
    if (gitDir || workTree) return { gitDir, workTree };
  }
  return null;
}

function resolveRepoRoot(toolInput = {}, options = {}) {
  const command = String(toolInput.command || '');
  const callCwd = toolInput && toolInput.cwd != null ? String(toolInput.cwd).trim() : '';
  const sessionOpt = options && (options.sessionCwd !== undefined ? options.sessionCwd : options.cwd);
  const sessionCwd = sessionOpt != null ? String(sessionOpt).trim() : '';
  const effectiveCwd = resolveToolCallCwd(toolInput, options);
  const baseCwd = effectiveCwd || process.cwd();
  const paired = extractGitContextPair(command);
  if (paired && paired.gitDir && paired.workTree) {
    try {
      const resolvedGitDir = path.resolve(baseCwd, paired.gitDir);
      const resolvedWorkTree = path.resolve(baseCwd, paired.workTree);
      const root = execFileSync('git', ['--git-dir', resolvedGitDir, '--work-tree', resolvedWorkTree, 'rev-parse', '--show-toplevel'], {
        cwd: resolvedWorkTree,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (root) return root;
    } catch {
      // Fall through to standard candidate probing
    }
  }

  const minusC = extractGitMinusCPaths(command).map((entry) => path.resolve(baseCwd, entry));
  const resolvedInput = effectiveCwd && effectiveCwd !== toolInput.cwd ? { ...toolInput, cwd: effectiveCwd } : toolInput;
  const commandCwd = effectiveCommandCwd(command, resolvedInput);
  const repoPathStr = toolInput && toolInput.repoPath != null ? String(toolInput.repoPath).trim() : '';
  // Suppress process.cwd() fallback whenever any explicit directory was supplied, even if nonexistent.
  const hasExplicitDir = Boolean(callCwd || sessionCwd || repoPathStr);
  const candidates = [];
  const seen = new Set();
  for (const value of [
    ...minusC,
    commandCwd,
    repoPathStr ? path.resolve(baseCwd, repoPathStr) : null,
    effectiveCwd,
    hasExplicitDir ? null : process.cwd(),
  ]) {
    if (!value) continue;
    const resolved = path.resolve(String(value));
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    candidates.push(resolved);
  }

  for (const cwd of candidates) {
    const root = gitToplevel(cwd);
    if (root) return root;
  }

  return null;
}

// `git rev-parse --show-toplevel` ran about 20 times per gate-check (once per gate that looks
// at affected files), about 70 ms of process spawns for one tool call. The answer only changes
// when the nearest `.git` entry appears, disappears or is replaced, so it is cached against a
// stamp of that entry. The stamp is a few stat calls, not a process.
const gitToplevelCache = new Map();
function nearestGitMarker(cwd) {
  let dir = cwd;
  for (let depth = 0; depth < 128; depth += 1) {
    const marker = path.join(dir, '.git');
    try {
      const stat = fs.statSync(marker);
      return `${marker}:${stat.ino}:${stat.mtimeMs}:${stat.isFile() ? 'f' : 'd'}`;
    } catch (err) {
      if (err && err.code !== 'ENOENT' && err.code !== 'ENOTDIR') return null;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  try {
    return `none:${fs.statSync(cwd).ino}`;
  } catch {
    return null;
  }
}

function gitToplevelUncached(cwd) {
  const fast = require('./project-identity').resolveGitToplevelFast(cwd);
  if (fast) return fast;
  try {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim() || null;
  } catch {
    return null;
  }
}

function gitToplevel(cwd) {
  const env = process.env;
  // Git's own location overrides change the answer without touching the tree, so they key the cache.
  const key = [cwd, env.GIT_DIR, env.GIT_WORK_TREE, env.GIT_CEILING_DIRECTORIES, env.GIT_DISCOVERY_ACROSS_FILESYSTEM]
    .map((v) => v || '').join('\0');
  const stamp = nearestGitMarker(cwd);
  if (!stamp) return gitToplevelUncached(cwd);
  // Not inside any repository (real path, bare repos and GIT_DIR/GIT_WORK_TREE checked): git would fail, so skip the spawn.
  if (stamp.startsWith('none:') && require('./project-identity').outsideAnyRepo(cwd)) return null;
  const hit = gitToplevelCache.get(key);
  if (hit && hit.stamp === stamp) return hit.root;
  const root = gitToplevelUncached(cwd);
  if (gitToplevelCache.size > 256) gitToplevelCache.clear();
  gitToplevelCache.set(key, { stamp, root });
  return root;
}

function toRepoRelativePath(filePath, repoRoot) {
  const value = String(filePath || '').trim();
  if (!value) return '';
  if (repoRoot && path.isAbsolute(value)) {
    const candidates = [[path.resolve(repoRoot), path.resolve(value)]];
    try {
      const rootReal = fs.realpathSync.native(repoRoot);
      let valueReal = null;
      try {
        valueReal = fs.realpathSync.native(value);
      } catch {
        const parentReal = fs.realpathSync.native(path.dirname(value));
        valueReal = path.join(parentReal, path.basename(value));
      }
      candidates.push([rootReal, valueReal]);
    } catch {
      // Fall back to lexical path comparison below.
    }

    for (const [rootCandidate, valueCandidate] of candidates) {
      const relative = path.relative(rootCandidate, valueCandidate);
      if (!relative.startsWith('..') && !path.isAbsolute(relative)) {
        return normalizePosix(relative);
      }
    }
  }
  return normalizePosix(value);
}

function collectInlineAffectedFiles(toolInput = {}, repoRoot) {
  const collected = [];
  const arrayFields = [
    toolInput.changed_files,
    toolInput.changedFiles,
    toolInput.files,
    toolInput.file_paths,
    toolInput.filePaths,
    toolInput.paths,
  ];

  for (const field of arrayFields) {
    if (!Array.isArray(field)) continue;
    for (const entry of field) {
      const normalized = toRepoRelativePath(entry, repoRoot);
      if (normalized) collected.push(normalized);
    }
  }

  const scalarFields = [
    toolInput.file_path,
    toolInput.filePath,
    toolInput.notebook_path,
    toolInput.notebookPath,
    toolInput.path,
  ];
  for (const field of scalarFields) {
    const normalized = toRepoRelativePath(field, repoRoot);
    if (normalized) collected.push(normalized);
  }

  return [...new Set(collected)];
}

function getUpstreamRef(repoRoot) {
  const upstream = safeExecFileLines('git', ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], repoRoot)[0];
  if (upstream) return upstream;
  const remoteHead = safeExecFileLines('git', ['symbolic-ref', 'refs/remotes/origin/HEAD'], repoRoot)[0];
  if (remoteHead) return remoteHead.replace(/^refs\/remotes\//, '');
  return null;
}

function getBranchDiffFiles(repoRoot) {
  const upstream = getUpstreamRef(repoRoot);
  if (upstream) {
    return safeExecFileLines('git', ['diff', '--name-only', `${upstream}...HEAD`], repoRoot);
  }
  const headParent = safeExecFileLines('git', ['rev-parse', '--verify', 'HEAD~1'], repoRoot)[0];
  if (headParent) {
    return safeExecFileLines('git', ['diff', '--name-only', 'HEAD~1..HEAD'], repoRoot);
  }
  return safeExecFileLines('git', ['diff', '--name-only'], repoRoot);
}

// `git add`/`git commit` accept an explicit pathspec, and when one is present it — not the
// working tree — defines what the command actually touches. Scanning the whole tree here
// reported every dirty file as "affected", so in a repo with a large dirty tree (e.g. one
// shared by several agents) a correctly scoped `git add -- a.js b.js` was reported as
// thousands of affected files and tripped task-scope / protected-file gates that the command
// never actually violated. Only fall back to a full tree scan when the command really does
// stage broadly (`git add .`, `-A`, `-u`, or no pathspec at all).
const GIT_BROAD_ADD_FLAGS = new Set(['-A', '--all', '-u', '--update', '--no-ignore-removal', '--ignore-removal']);

// Minimal shell-word splitter: honours single/double quotes so a quoted path with spaces
// stays one token. Deliberately does not expand variables or globs — an unresolvable token
// is treated as "broad" by the callers below rather than guessed at.
function tokenizeShellWords(segment) {
  const tokens = [];
  let current = '';
  let quote = null;
  let hasContent = false;
  for (let i = 0; i < segment.length; i++) {
    const char = segment[i];
    // A backslash escapes the next character outside single quotes. Without this,
    // `git add my\ dir/file.js` split at the escaped space into two fictional paths
    // and the gates evaluated files git never touches.
    if (char === '\\' && quote !== "'" && i + 1 < segment.length) {
      current += segment[i + 1];
      hasContent = true;
      i += 1;
      continue;
    }
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      hasContent = true;
      continue;
    }
    if (/\s/.test(char)) {
      if (hasContent || current) tokens.push(current);
      current = '';
      hasContent = false;
      continue;
    }
    current += char;
  }
  if (hasContent || current) tokens.push(current);
  return tokens;
}

// Isolate the `git <sub>` run from a compound command so `git add a.js && git push` only
// contributes `a.js` to the add pathspec.
function extractGitSubcommandSegments(command, subcommand) {
  const segments = [];
  const pattern = new RegExp(`\\bgit\\s+${subcommand}\\b`, 'gi');
  let match;
  while ((match = pattern.exec(command)) !== null) {
    const rest = command.slice(match.index + match[0].length);
    const stop = rest.search(/(?:&&|\|\||[;|\n])/);
    segments.push(stop === -1 ? rest : rest.slice(0, stop));
  }
  return segments;
}

/**
 * Resolve the explicit pathspec of a git subcommand.
 *
 * @returns {{ broad: boolean, paths: string[] }} `broad` means "no usable pathspec — the
 *   command may touch anything", which keeps the previous full-tree-scan behaviour.
 */
function parseGitPathspec(command, subcommand, options = {}) {
  // `separatorOnly` is for subcommands whose bare arguments are usually flag VALUES rather
  // than paths (`git commit -m "msg"`), where only tokens after `--` are a real pathspec.
  const separatorOnly = options.separatorOnly === true;
  const segments = extractGitSubcommandSegments(command, subcommand);
  if (!segments.length) return { broad: true, paths: [] };

  const paths = [];
  for (const segment of segments) {
    const tokens = tokenizeShellWords(segment);
    let afterSeparator = false;
    let sawPath = false;
    for (const token of tokens) {
      if (!token) continue;
      if (token === '--') { afterSeparator = true; continue; }
      if (separatorOnly && !afterSeparator) continue;
      if (!afterSeparator && token.startsWith('-')) {
        if (GIT_BROAD_ADD_FLAGS.has(token)) return { broad: true, paths: [] };
        // `--pathspec-from-file` / interactive modes read paths we cannot resolve here.
        if (/^--pathspec-from-file/.test(token) || token === '-i' || token === '--interactive'
          || token === '-p' || token === '--patch') {
          return { broad: true, paths: [] };
        }
        continue;
      }
      // A shell metacharacter or unexpanded glob/variable means the real pathspec is
      // unknown at gate time — stay conservative rather than under-reporting.
      if (/[*?$`]|^~/.test(token)) return { broad: true, paths: [] };
      if (token === '.' || token === './') return { broad: true, paths: [] };
      // Git pathspec MAGIC (gitglossary(7)): `:(exclude)x`, `:!x`, `:(icase)x`, `:/`, `:(top)`.
      // These select a materially different set than the literal string — notably an
      // exclude-only pathspec behaves as if NO pathspec were given, staging everything else.
      // Treating them literally let them evade task-scope and protected-file checks entirely.
      if (token.startsWith(':')) return { broad: true, paths: [] };
      paths.push(token);
      sawPath = true;
    }
    if (!sawPath) return { broad: true, paths: [] };
  }

  return paths.length ? { broad: false, paths } : { broad: true, paths: [] };
}

// A pathspec is relative to the shell's working directory, NOT the repo root. With
// cwd=/repo/src, `git add a.js` stages src/a.js — reporting `a.js` made task-scope and
// protected-file gates evaluate the wrong path, so a protected src/a.js edit could pass.
// Track a leading `cd` too, since `cd src && git add a.js` is the common shape.
// Returns null when the working directory cannot be determined. A `cd` whose target is a
// glob or variable makes every later relative pathspec unresolvable — resolving it against
// the ORIGINAL directory would silently produce a wrong path, which is exactly the
// guess-instead-of-widen mistake that made pathspec magic evade scope checks. Callers treat
// null as "unknown" and fall back to broad.
function effectiveCommandCwd(command, toolInput) {
  const callCwd = toolInput && toolInput.cwd != null ? String(toolInput.cwd).trim() : '';
  const repoPath = toolInput && toolInput.repoPath != null ? String(toolInput.repoPath).trim() : '';
  let cwd = String(callCwd || repoPath || process.cwd());
  const commandStr = String(command || '');
  const gitCMatch = commandStr.match(/(?:^|\s)git(?:\s+-[^\s]+)*\s+-C(?:\s+|=)(?:'([^']+)'|"([^"]+)"|([^\s'"]+))/i);
  const gitCDir = gitCMatch ? (gitCMatch[1] || gitCMatch[2] || gitCMatch[3] || '').trim() : '';
  if (gitCDir) {
    let target = gitCDir;
    if (target.startsWith('~/')) {
      target = path.join(os.homedir(), target.slice(2));
    }
    return path.resolve(cwd, target);
  }
  const segments = commandStr.split(/\r?\n|&&|\|\||[;|&]/);
  for (const segment of segments) {
    // Parsed without a regex: /^cd\s+(?:--\s+)?(.+)$/ has adjacent \s+ groups that backtrack
    // polynomially on input like `cd\t\t\t…` (js/polynomial-redos). The command comes
    // straight off the pending tool call, so stalling here stalls the gate.
    const trimmed = segment.trim();
    if (!trimmed.startsWith('cd')) break;    // only a LEADING cd chain applies
    const afterCd = trimmed.slice(2);
    if (afterCd && !/^[ \t]/.test(afterCd)) break;   // `cdfoo` is not `cd`
    let argText = afterCd.trim();
    if (argText === '--') argText = '';
    else if (argText.startsWith('--') && /^[ \t]/.test(argText.slice(2))) argText = argText.slice(2).trim();
    const target = tokenizeShellWords(argText)[0];
    if (!target) break;                      // bare `cd` -> home; leave scope resolution alone
    if (/[*?$`]/.test(target)) return null;
    let targetResolved = target;
    if (targetResolved.startsWith('~/')) {
      targetResolved = path.join(os.homedir(), targetResolved.slice(2));
    }
    cwd = path.resolve(cwd, targetResolved);
  }
  return cwd;
}

// Keep a tree-derived file only when it falls inside one of the declared pathspecs, so a
// directory pathspec (`git add src/`) still reports the files under it and nothing else.
function isExistingDirectory(relPath, repoRoot) {
  if (!repoRoot) return false;
  try {
    return fs.statSync(path.join(repoRoot, relPath)).isDirectory();
  } catch {
    return false;
  }
}

function isUnderPathspec(relPath, pathspecs) {
  return pathspecs.some((spec) => relPath === spec || relPath.startsWith(`${spec}/`));
}

// Linear trailing-slash strip. A regex like /\/+$/ backtracks polynomially on a long run of
// slashes (js/polynomial-redos), and the pathspec comes straight off the pending command —
// stalling the gate is itself a way to defeat it.
function stripTrailingSlashes(value) {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') end -= 1;
  return value.slice(0, end);
}

function isInsideDir(target, dir) {
  const rel = path.relative(path.resolve(dir), path.resolve(target));
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

// A leading `cd` into another checkout: git reads pathspecs against THAT repo, so its
// `.gitignore` stays `.gitignore` instead of a fake path under repoRoot that globs miss.
function outsideCheckoutRoot(commandCwd, repoRoot) {
  if (!commandCwd || !repoRoot || isInsideDir(commandCwd, repoRoot)) return null;
  return (fs.existsSync(commandCwd) && safeExecFileLines('git', ['rev-parse', '--show-toplevel'], commandCwd)[0])
    || path.resolve(commandCwd);
}

function applyPathspecScope(files, treeFiles, pathspec, repoRoot, commandCwd) {
  if (pathspec.broad) {
    for (const filePath of treeFiles) files.add(normalizePosix(filePath));
    return;
  }
  const otherRoot = outsideCheckoutRoot(commandCwd, repoRoot);
  const specs = pathspec.paths
    .map((entry) => (path.isAbsolute(entry) ? entry : path.resolve(commandCwd || repoRoot || '.', entry)))
    .map((entry) => (otherRoot && isInsideDir(entry, otherRoot) && !isInsideDir(entry, repoRoot)
      ? path.relative(otherRoot, entry)
      : toRepoRelativePath(entry, repoRoot)))
    .filter(Boolean)
    .map((entry) => stripTrailingSlashes(normalizePosix(entry)));
  if (!specs.length) {
    for (const filePath of treeFiles) files.add(normalizePosix(filePath));
    return;
  }
  const matchedSpecs = new Set();
  for (const filePath of treeFiles) {
    const normalized = normalizePosix(filePath);
    for (const spec of specs) {
      if (normalized === spec || normalized.startsWith(`${spec}/`)) {
        files.add(normalized);
        matchedSpecs.add(spec);
      }
    }
  }
  // An explicitly named file is in scope even when the tree scan does not list it (e.g. it
  // is already staged). A directory spec that matched tree files is not itself a file, and
  // an unmatched directory contributes nothing.
  for (const spec of matchedSpecs.size === specs.length ? [] : specs) {
    if (matchedSpecs.has(spec)) continue;
    if (isExistingDirectory(spec, repoRoot)) continue;
    files.add(spec);
  }
}

// Git accepts global options BETWEEN `git` and the subcommand: `git -C <dir> push`,
// `git -c k=v clean`, `git --git-dir=<p> reset`. Every command-pattern gate here is written
// against the plain `git <subcommand>` form, so inserting one option was enough to walk past
// force-push, git-reset-hard, git-clean-force and the local-only gates entirely — and to make
// extractAffectedFiles report nothing, which silently disarms the task-scope and
// protected-file gates too. Canonicalize the options away so the same command is recognised
// however it is spelled. Callers match the ORIGINAL and the canonical form, so this can only
// ever add a match, never remove one.
const GIT_GLOBAL_OPTION_AFTER_GIT = /\bgit\s+(?:-[cC]\s*(?:\\.|[^\s"'\\;|&]|"(?:\\.|[^"\\])*"|'[^']*')+|--(?:git-dir|work-tree|namespace|exec-path|super-prefix|config-env|attr-source)(?:=(?:\\.|[^\s"'\\;|&]|"(?:\\.|[^"\\])*"|'[^']*')+|\s+(?:\\.|[^\s"'\\;|&]|"(?:\\.|[^"\\])*"|'[^']*')+)|--(?:paginate|no-pager|bare|literal-pathspecs|glob-pathspecs|noglob-pathspecs|icase-pathspecs|no-replace-objects|no-optional-locks|no-advice|no-lazy-fetch)|-[pP])\s+/g;

function canonicalizeGitCommand(command) {
  let out = String(command || '');
  // Bounded: a crafted command with many stacked options must not loop unboundedly.
  for (let i = 0; i < 12; i += 1) {
    const next = out.replace(GIT_GLOBAL_OPTION_AFTER_GIT, 'git ');
    if (next === out) break;
    out = next;
  }
  return out;
}

// The catastrophic gate patterns anchor the command position as `(?:^|[;&|]\s*)`, i.e. the
// command must sit at the very start of the string or immediately after ; & |. That anchor
// exists to avoid matching a command mentioned inside a quoted string, but it is far too
// narrow: it does not recognise a command on a NEW LINE, nor any of the ordinary ways a
// binary gets invoked. Each of the following defeated git-reset-hard and git-clean-force on
// shipped main — no gate matched at all:
//
//   sudo git reset --hard          GIT_DIR=… git reset --hard      /usr/bin/git reset --hard
//   command git reset --hard       "git" reset --hard              \git reset --hard
//   echo hi\ngit reset --hard
//
// Rather than complicate every gate's regex, canonicalize the command POSITION: split on
// separators (including newlines), strip env-assignment prefixes, wrapper binaries and any
// directory/quoting on the binary token, then rejoin with `; ` so the existing anchor sees a
// clean command. Callers match the original AND the canonical form, so this only ever adds.
const COMMAND_WRAPPERS = new Set([
  'sudo', 'doas', 'command', 'builtin', 'exec', 'nohup', 'time', 'env',
  'nice', 'ionice', 'setsid', 'stdbuf', 'xargs',
]);
const ENV_ASSIGNMENT_PREFIX = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]*)\s+/;
const WRAPPER_HEAD = /^([A-Za-z_][\w.-]*)\s+/;
const LITERAL_COMMAND_SUBSTITUTION_HEADS = [
  /^\$\(\s*printf\s+(?:(?:['"]?%s['"]?)\s+)?(['"]?)([A-Za-z_][\w.-]*)\1\s*\)\s+/,
  /^\$\(\s*echo\s+(['"]?)([A-Za-z_][\w.-]*)\1\s*\)\s+/,
  /^\$\(\s*(?:command\s+-v|which)\s+(['"]?)([A-Za-z_][\w.-]*)\1\s*\)\s+/,
];

function canonicalizeLiteralCommandSubstitutionHead(segment) {
  for (const pattern of LITERAL_COMMAND_SUBSTITUTION_HEADS) {
    const match = String(segment || '').match(pattern);
    if (match) return `${match[2]} ${String(segment).slice(match[0].length)}`;
  }
  return segment;
}

function canonicalizeSegmentHead(segment) {
  let text = String(segment || '').trim();
  for (let i = 0; i < 12; i += 1) {
    const before = text;
    // Resolve only literal, side-effect-free command-position substitutions.
    // Never execute or guess arbitrary shell; this closes common `$(printf git)`
    // and `$(command -v git)` spellings while keeping matching deterministic.
    text = canonicalizeLiteralCommandSubstitutionHead(text);
    text = text.replace(ENV_ASSIGNMENT_PREFIX, '');
    const wrapper = text.match(WRAPPER_HEAD);
    if (wrapper && COMMAND_WRAPPERS.has(wrapper[1].toLowerCase())) {
      text = text.slice(wrapper[0].length);
    }
    if (text === before) break;
  }
  // Unwrap quoting/escaping on the binary token: "git" / 'git' / \git
  text = text.replace(/^\\(?=[A-Za-z_])/, '');
  text = text.replace(/^(['"])([^'"\s]+)\1/, '$2');
  // Drop a leading directory on the binary token: /usr/bin/git, ./bin/git, ../git
  text = text.replace(/^((?:\.{1,2})?(?:\/[^\s/]+)*\/)([^\s/]+)/, '$2');
  return text;
}

function canonicalizeCommandPositions(command) {
  const text = String(command || '');
  if (!text) return '';
  return text
    .split(/\r?\n|&&|\|\||[;|&]/)
    .map((segment) => canonicalizeSegmentHead(segment))
    .filter((segment) => segment.length > 0)
    .join('; ');
}

// Full canonical form used for gate matching.
function canonicalizeCommandForGates(command) {
  return canonicalizeGitCommand(canonicalizeCommandPositions(command));
}

// Some gates anchor with a BARE `^` (local-only-git-writes, task-scope-required,
// branch-governance-required, release-readiness-required) rather than the
// `(?:^|[;&|]\s*)` form. A bare `^` only ever matches the FIRST command in the string, so
// `echo hi && git commit -m x` slipped past while `git commit -m x` was denied — and
// chaining is how agents normally work. Offer each canonicalized SEGMENT as its own
// candidate so a `^` anchor sees every command in the chain, not just the head.
//
// This stays additive: unanchored patterns already match anywhere, so per-segment testing
// adds nothing for them, and a `^` pattern matching a later segment is exactly the gate's
// intent. A command merely quoted inside another (`echo "git commit"`) is unaffected,
// because the segment head is still `echo`.
function gateMatchCandidates(matchText) {
  const canonical = canonicalizeCommandForGates(matchText);
  const candidates = [matchText];
  if (canonical && canonical !== matchText) candidates.push(canonical);
  for (const segment of canonical.split('; ')) {
    const trimmed = segment.trim();
    if (trimmed && trimmed !== canonical) candidates.push(trimmed);
  }
  return candidates;
}

// Compile a gate's pattern. JavaScript rejects PCRE-style inline flags such as a
// leading `(?i)`, which users copy from other tools; accept that prefix as the
// `i` flag. A pattern that still fails to compile used to make its gate silently
// inert, so warn once per gate on stderr instead of failing quietly.
const warnedInvalidGatePatterns = new Set();
function compileGatePattern(gate, toolName) {
  let source = String(gate.pattern);
  let flags = '';
  const inline = /^\(\?([a-z]+)\)/.exec(source);
  if (inline && /^[ims]+$/.test(inline[1])) {
    flags = Array.from(new Set(inline[1].split(''))).join('');
    source = source.slice(inline[0].length);
  }
  // Anchor db-drop-table-production to bare SQL or database CLIs (matching db-drop-database-or-schema)
  // so read-only search commands like `grep -rn "DROP TABLE" migrations/` and `console.log('DROP TABLE')`
  // are never hard-denied while actual SQL execution remains blocked.
  if (gate.id === 'db-drop-table-production' && toolName === 'Bash' && source.startsWith('DROP\\s+TABLE')) {
    if (!flags.includes('m')) flags += 'm';
    source = '(?:^|[;&|(]\\s*|\\b(?:bash|sh|zsh)\\s+-c\\s+[\'"]\\s*|\\bcmd(?:\\.exe)?\\s+/[ck]\\s+[\'"]?\\s*)(?:(?:sudo|command|exec|time|nohup)\\s+|env\\s+(?:\\S+=\\S*\\s+)*|\\S+=\\S*\\s+)*(?:(?:psql|mysql|mariadb|sqlite3|sqlcmd|duckdb|clickhouse(?:-client)?|snowsql|cockroach\\s+sql|trino|presto|mongosh?)\\b(?:[^\\n\'%|;&]*?\\s(?:-c|-e|--command|--execute)[=\\s]*[\'"]?\\s*|[^\\n\'%|;&]*?["\\s])?)?' + source;
  }
  // A recorded executable must start at a program boundary: "pnpm test" contains "npm test".
  // Keep user regexes and cross-runner script families (npm run / pnpm run) as written.
  const firstToken = gate.intent?.tokens?.[0];
  const escaped = firstToken && firstToken.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const leadsSource = escaped && [firstToken, escaped, `\\./${escaped}`, `./${firstToken}`].some((p) => source.startsWith(`${p} `));
  if (toolName === 'Bash' && gate.source === 'auto-promote' && gate.fromToolCall === true
    && gate.intent?.kind === 'command-family' && leadsSource) {
    source = `(?<![\\w.-])${source}`;
  }
  try {
    return new RegExp(source, flags);
  } catch (err) {
    const key = gate.id || source;
    if (!warnedInvalidGatePatterns.has(key)) {
      warnedInvalidGatePatterns.add(key);
      process.stderr.write(`[thumbgate] gate "${key}" has an invalid pattern and is skipped: ${err.message}\n`);
    }
    throw err;
  }
}

function patternMatchesCommand(regex, matchText) {
  return gateMatchCandidates(matchText).some((candidate) => regex.test(candidate));
}

// `cd ~/.codex && apply_patch <<…` names its files from that folder.
function shellPatchCwd(command, cwd) {
  const { cdTarget } = scanShellApplyPatch(command);
  if (!cdTarget) return cwd;
  const dir = cdTarget.replace(/^(?:~|\$\{?HOME\}?)(?=\/|$)/, () => os.homedir())
    .replace(/^\$\{?CODEX_HOME\}?(?=\/|$)/, () => process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
  return path.resolve(cwd || process.cwd(), dir);
}

// A custom or symlinked Codex home: compare the paths the edit names, as written and resolved, with the two files
// Codex reads hooks from. The repo-relative forms lose a leading slash, so this reads the tool input itself.
function editsCustomCodexHooks(toolInput, options = {}) {
  const home = path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
  const real = (file) => {
    for (const probe of [file, path.dirname(file)]) {
      try { return path.join(fs.realpathSync.native(probe), path.relative(probe, file)); } catch { /* not created yet */ }
    }
    return file;
  };
  const targets = new Set(['hooks.json', 'config.toml'].flatMap((name) => [path.join(home, name), real(path.join(home, name))]));
  const base = resolveToolCallCwd(toolInput, options) || process.cwd();
  return [toolInput.file_path, toolInput.notebook_path, ...(Array.isArray(toolInput.file_paths) ? toolInput.file_paths : [])]
    .filter((file) => typeof file === 'string' && file)
    .map((file) => path.resolve(base, file))
    .some((file) => targets.has(file) || targets.has(real(file)));
}

function extractAffectedFiles(toolName, toolInput = {}, options = {}) {
  if (process.env.THUMBGATE_SANDBOX_EVAL === '1') return { repoRoot: null, files: [] };
  // Per-call toolInput.cwd always wins over session options.cwd; fall back to options.cwd when omitted.
  const targetCwd = resolveToolCallCwd(toolInput, options);
  const inputWithCwd = targetCwd && targetCwd !== toolInput.cwd ? { ...toolInput, cwd: targetCwd } : toolInput;
  const repoRoot = resolveRepoRoot(inputWithCwd, options);
  const files = new Set(collectInlineAffectedFiles(inputWithCwd, repoRoot));
  // Full canonicalization, not just the git-option pass: `"git" add .` and `sudo git add .`
  // otherwise fail the `\bgit\s+add\b` probes below and yield ZERO affected files, which in
  // turn makes the scope gates (task-scope-required, protected-file-approval-required) find
  // no violation and fall through — the file-list half of the same bypass.
  const command = canonicalizeCommandForGates(String(inputWithCwd.command || ''));

  const commandCwd = effectiveCommandCwd(command, inputWithCwd);
  // An unresolvable `cd` makes every relative pathspec meaningless; widen rather than guess.
  const cwdUnknown = commandCwd === null;

  if (toolName === 'Bash' && repoRoot && command) {
    if (/\bgit\s+commit\b/i.test(command)) {
      // For commit only an explicit `-- <pathspec>` narrows the staged set; bare arguments
      // after `git commit` are almost always flag values (`-m "msg"`), so anything else
      // keeps the staged-diff behaviour.
      const commitSpec = /\bgit\s+commit\b[^;|&\n]*?\s--\s/i.test(command)
        ? parseGitPathspec(command, 'commit', { separatorOnly: true })
        : { broad: true, paths: [] };
      // `git commit -- <pathspec>` commits tracked files straight from the WORKING TREE, not
      // only what is staged. Filtering the cached diff alone dropped exactly those files, so
      // scope and protected-file gates missed changes the commit really carries.
      const candidates = commitSpec.broad
        ? safeExecFileLines('git', ['diff', '--cached', '--name-only'], repoRoot)
        : [
          ...safeExecFileLines('git', ['diff', '--cached', '--name-only'], repoRoot),
          ...safeExecFileLines('git', ['diff', '--name-only'], repoRoot),
        ];
      applyPathspecScope(files, candidates, cwdUnknown ? { broad: true, paths: [] } : commitSpec, repoRoot, commandCwd);
    }

    if (/\bgit\s+add\b/i.test(command)) {
      const treeFiles = [
        ...safeExecFileLines('git', ['diff', '--name-only'], repoRoot),
        ...safeExecFileLines('git', ['ls-files', '--others', '--exclude-standard'], repoRoot),
      ];
      const addSpec = cwdUnknown ? { broad: true, paths: [] } : parseGitPathspec(command, 'add');
      applyPathspecScope(files, treeFiles, addSpec, repoRoot, commandCwd);
    }

    if (/\bgit\s+push\b/i.test(command) || /\bgh\s+pr\s+(?:create|merge)\b/i.test(command) || isGhApiPrCreateCommand(command)) {
      if (files.size === 0) {
        for (const filePath of getBranchDiffFiles(repoRoot)) {
          files.add(normalizePosix(filePath));
        }
      }
    }
  }

  return {
    repoRoot,
    files: [...files].filter(Boolean),
  };
}

function isHighRiskAction(toolName, toolInput = {}, affectedFiles = []) {
  if (EDIT_LIKE_TOOLS.has(toolName)) return true;
  if (toolName !== 'Bash') return false;
  const command = String(toolInput.command || '');
  // Original high-risk pattern (git writes, publishes, destructive ops)
  if (HIGH_RISK_BASH_PATTERN.test(command) || isDestructiveDeleteCommand(command)) return true;
  if (isGhApiPrCreateCommand(command)) return true;
  // Broadened: any Bash command that modifies files or has side effects.
  // Excludes pure read/analysis commands (node --test, cat, ls, echo, etc.)
  // to avoid false positives on benign operations.
  if (/\b(sed|awk|mv|cp|chmod|chown|truncate|tee|patch)\b/.test(command)) return true;
  // A script named for reading (stats, status, list, doctor, check...) is not a side effect, and a plain GET
  // (a sign-in check) sends nothing. 9 Dec 2026 field report: both were denied through an unrelated lesson.
  if (/\b(npm\s+(?:run|exec|install)|yarn|pnpm)\b/.test(command) && !readOnlyCalls.isReadOnlyScriptRun(command)) return true;
  if (/\b(curl|wget)\b/.test(command) && !readOnlyCalls.isPlainGetRequest(command)) return true;
  return false;
}

function normalizeRiskToken(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function singularizeRiskToken(token) {
  const value = String(token || '').trim();
  if (value.length > 3 && value.endsWith('ies')) return `${value.slice(0, -3)}y`;
  if (value.length > 3 && value.endsWith('s')) return value.slice(0, -1);
  return value;
}

function riskTokenVariants(token) {
  const normalized = singularizeRiskToken(token);
  const variants = new Set([token, normalized]);
  const synonyms = {
    comment: ['comment', 'comments', 'review', 'reviews', 'reply', 'replies', 'thread', 'threads'],
    thread: ['thread', 'threads', 'review', 'reviews', 'comment', 'comments'],
    bot: ['bot', 'bots', 'automation', 'automated', 'assistant', 'claude', 'codex'],
    pr: ['pr', 'pull', 'pullrequest', 'pullrequests'],
    file: ['file', 'files', 'path', 'paths'],
    test: ['test', 'tests', 'ci', 'coverage', 'verify', 'verification'],
  };
  for (const candidate of [token, normalized]) {
    for (const item of synonyms[candidate] || []) {
      variants.add(item);
      variants.add(singularizeRiskToken(item));
    }
  }
  return [...variants].filter(Boolean);
}

function normalizeRiskTagEntry(entry) {
  if (!entry) return null;
  if (typeof entry === 'string') {
    return { tag: entry };
  }
  if (typeof entry !== 'object') return null;
  const tag = entry.tag || entry.key || entry.name || entry.domain || entry.label || entry.id;
  if (!tag) return null;
  return {
    tag: String(tag),
    count: Number(entry.count ?? entry.examples ?? entry.exampleCount ?? entry.total ?? entry.samples),
    failures: Number(entry.failures ?? entry.failureCount),
    riskRate: Number(entry.riskRate ?? entry.rate ?? entry.failureRate ?? entry.score ?? entry.riskScore),
  };
}

function collectBoostedRiskTags(toolInput = {}) {
  const boostedRisk = toolInput.boostedRisk && typeof toolInput.boostedRisk === 'object'
    ? toolInput.boostedRisk
    : {};
  const sources = [
    toolInput.highRiskTags,
    toolInput.riskTags,
    boostedRisk.highRiskTags,
    boostedRisk.tags,
    boostedRisk.highRiskDomains,
  ];
  const tags = [];
  for (const source of sources) {
    if (Array.isArray(source)) {
      tags.push(...source.map(normalizeRiskTagEntry).filter(Boolean));
    }
  }
  return tags;
}

function isBoostedRiskHigh(toolInput = {}) {
  const boostedRisk = toolInput.boostedRisk && typeof toolInput.boostedRisk === 'object'
    ? toolInput.boostedRisk
    : {};
  const level = String(boostedRisk.riskLevel || boostedRisk.level || boostedRisk.mode || '').toLowerCase();
  if (/\b(?:high|critical|block|deny)\b/.test(level)) return true;

  const riskScore = Number(boostedRisk.riskScore ?? boostedRisk.score ?? boostedRisk.riskRate ?? boostedRisk.failureRate ?? boostedRisk.baseRate);
  if (Number.isFinite(riskScore) && riskScore >= BOOSTED_RISK_BLOCK_SCORE) return true;

  const exampleCount = Number(boostedRisk.exampleCount ?? boostedRisk.count ?? boostedRisk.samples ?? boostedRisk.total);
  const failureCount = Number(boostedRisk.failureCount ?? boostedRisk.failures);
  if (
    Number.isFinite(exampleCount) &&
    exampleCount >= BOOSTED_RISK_MIN_EXAMPLES &&
    Number.isFinite(failureCount) &&
    failureCount / Math.max(exampleCount, 1) >= BOOSTED_RISK_BLOCK_SCORE
  ) {
    return true;
  }

  return collectBoostedRiskTags(toolInput).some((entry) => {
    if (Number.isFinite(entry.riskRate) && entry.riskRate >= BOOSTED_RISK_BLOCK_SCORE) return true;
    if (Number.isFinite(entry.count) && entry.count >= BOOSTED_RISK_MIN_EXAMPLES && !Number.isFinite(entry.riskRate)) return true;
    if (
      Number.isFinite(entry.count) &&
      entry.count >= BOOSTED_RISK_MIN_EXAMPLES &&
      Number.isFinite(entry.failures) &&
      entry.failures / Math.max(entry.count, 1) >= BOOSTED_RISK_BLOCK_SCORE
    ) {
      return true;
    }
    return false;
  });
}

function riskTagMatchesAction(tag, actionContext) {
  const normalizedTag = normalizeRiskToken(tag);
  const normalizedAction = normalizeRiskToken(actionContext);
  if (!normalizedTag || !normalizedAction) return false;
  const actionTokens = new Set(normalizedAction.split(/\s+/).filter(Boolean));
  const tagTokens = normalizedTag.split(/\s+/).filter(Boolean);
  return tagTokens.some((token) => riskTokenVariants(token).some((variant) => actionTokens.has(variant)));
}

function evaluateBoostedRiskTagGuard(toolName, toolInput = {}) {
  const tags = collectBoostedRiskTags(toolInput);
  if (tags.length === 0 || !isBoostedRiskHigh(toolInput)) return null;

  const actionContext = extractActionContext(toolName, toolInput);
  const matchedTag = tags.find((entry) => riskTagMatchesAction(entry.tag, actionContext));
  if (!matchedTag) return null;

  const matchText = toolInput.command || toolInput.file_path || toolInput.path || actionContext;
  const message = `Boosted-risk history matched this action (${matchedTag.tag}). This pattern is denied by default until explicit evidence lowers the risk.`;
  return {
    decision: 'deny',
    gate: 'boosted-risk-tag-default-deny',
    message,
    severity: 'critical',
    reasoning: [
      `High-risk tag "${matchedTag.tag}" matched "${String(matchText).slice(0, 120)}"`,
      `Risk threshold: score >= ${BOOSTED_RISK_BLOCK_SCORE} or at least ${BOOSTED_RISK_MIN_EXAMPLES} examples`,
      'Hook enforcement blocks this pre-tool call instead of relying on advisory recall',
    ],
  };
}

function isGitCommitCommand(toolName, toolInput = {}) {
  return toolName === 'Bash' && /\bgit\s+commit\b/i.test(String(toolInput.command || ''));
}

function isProtectedBranchName(branchName) {
  return /^(?:main|master|develop|dev|trunk|release)$/i.test(String(branchName || '').trim());
}

function detectBranchName(toolInput = {}, repoRoot = null) {
  const inline = toolInput.branchName || toolInput.currentBranch || toolInput.branch || toolInput.headRefName;
  if (inline) return String(inline).trim();
  if (!repoRoot) return '';
  return safeExecFileLines('git', ['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot)[0] || '';
}

function hasPrBranchContext(toolInput = {}, repoRoot = null) {
  if (toolInput.prNumber || toolInput.prUrl || toolInput.pullRequestNumber || toolInput.pullRequestUrl) {
    return true;
  }
  const branchName = detectBranchName(toolInput, repoRoot);
  return Boolean(branchName && !isProtectedBranchName(branchName));
}

function hasExplicitPrReference(toolInput = {}) {
  return Boolean(
    toolInput.prNumber || toolInput.prUrl || toolInput.pullRequestNumber || toolInput.pullRequestUrl
  );
}

const GH_BINARY_FIXED_PATH_DIRS = ['/usr/local/bin', '/usr/bin', '/bin', '/opt/homebrew/bin'];

// SonarCloud flags a bare `execFileSync('gh', ...)` as a PATH-injection hotspot
// (same reasoning as scripts/ci-cd-hygiene-audit.js resolveGhBinary). Resolve
// gh's absolute path from a fixed directory list — and ONLY that list. Never
// fall back to a PATH-resolved bare name: a workspace-controlled program
// earlier on $PATH would otherwise execute with this hook's privileges during
// a commit-time check, and could return crafted output to fake "merged" and
// bypass thread-resolution enforcement entirely (found by review on PR #3027).
function resolveGhBinaryForPrCheck() {
  for (const dir of GH_BINARY_FIXED_PATH_DIRS) {
    const candidate = path.join(dir, 'gh');
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // keep searching
    }
  }
  return null;
}

// 2026-07-24 self-lockout (issue #3025): a commit landing on a branch whose PR
// was already merged armed this gate forever — the premise ("verify PR
// threads") was checked purely by branch name, never against real GitHub PR
// state, so there was nothing left to satisfy it once the PR closed. This
// checks whether the branch's PR (if any) is already dormant — merged,
// closed, or nonexistent — in which case there is nothing to verify. Returns
// `{ dormant: true, reason }` when safe to skip the gate, `{ dormant: false }`
// when a real open PR exists (keep gating), or `null` when the check could
// not be completed (gh unavailable/unauthenticated/timed out) — callers must
// treat `null` as "cannot verify" and fall back to arming the gate as before,
// never as license to relax enforcement.
//
// Deliberately does NOT trust local git config (e.g. a missing
// `branch.<name>.remote`) as a signal that no PR exists: local config can be
// wrong or stale relative to GitHub (unset upstream, push under a different
// ref, etc.) while a real open PR with real unresolved threads still exists
// (found by review on PR #3027) — the live `gh` check is the only source of
// truth here.
function checkPrDormantForBranch(branchName, repoRoot, execFn = execFileSync) {
  if (!branchName || !repoRoot) return null;

  const ghBinary = resolveGhBinaryForPrCheck();
  if (!ghBinary) return null; // gh not found in a trusted location — cannot verify

  let raw;
  try {
    raw = execFn(ghBinary, ['pr', 'view', branchName, '--json', 'number,state'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    });
  } catch (error) {
    const stderr = String((error && error.stderr) || (error && error.message) || '');
    if (/no pull requests found/i.test(stderr)) {
      return { dormant: true, reason: 'no-pr-for-branch' };
    }
    return null; // gh unauthenticated/network error/timed out — cannot verify
  }

  let pr;
  try {
    pr = JSON.parse(raw);
  } catch {
    return null;
  }

  if (pr && pr.state === 'MERGED') return { dormant: true, reason: 'pr-merged', prNumber: pr.number };
  if (pr && pr.state === 'CLOSED') return { dormant: true, reason: 'pr-closed', prNumber: pr.number };
  return { dormant: false, reason: 'pr-open', prNumber: pr && pr.number };
}

function registerPrThreadResolutionClaimGate(toolName, toolInput = {}, execOverride, options = {}) {
  if (!isGitCommitCommand(toolName, toolInput)) return null;
  const repoRoot = resolveRepoRoot(toolInput, options);
  if (!hasPrBranchContext(toolInput, repoRoot)) return null;

  const branchName = detectBranchName(toolInput, repoRoot);

  // Only auto-detect dormant PRs when the branch name is the sole signal. An
  // explicit prNumber/prUrl is a direct claim from the caller that a specific
  // PR exists and matters here — trust it rather than re-deriving a possibly
  // different answer from the branch name.
  if (!hasExplicitPrReference(toolInput)) {
    const prState = checkPrDormantForBranch(branchName, repoRoot, execOverride || execFileSync);
    if (prState && prState.dormant) {
      // A dormant PR (merged/closed/nonexistent) means there is nothing to
      // verify for THIS commit — simply don't arm the gate. Deliberately does
      // NOT write to the shared pr_threads_checked/thread_resolution_verified
      // condition store: those keys are global, not scoped to a branch, so
      // writing to them here would leak satisfaction into a DIFFERENT
      // branch's pending gate if a commit on that branch arms it within the
      // same 5-minute TTL window — an agent could otherwise pre-satisfy the
      // gate by committing on an abandoned merged-PR branch first, then
      // switch to an active PR branch and skip real thread verification
      // (found by review on PR #3027).
      return null;
    }
  }

  const claimGate = registerClaimGate(
    PR_THREAD_RESOLUTION_CLAIM_PATTERN,
    PR_THREAD_RESOLUTION_REQUIRED_ACTIONS,
    'A PR-branch commit requires verified review-thread resolution before more tool calls or readiness claims.',
  );
  trackAction(PR_THREAD_RESOLUTION_ACTION, {
    branchName: branchName || null,
    repoRoot: repoRoot || null,
    commandHash: crypto.createHash('sha256').update(String(toolInput.command || '')).digest('hex'),
  });
  return claimGate;
}

function isThreadResolutionSatisfied(options = {}) {
  return PR_THREAD_RESOLUTION_REQUIRED_ACTIONS.some((actionId) => (
    hasAction(actionId) || isConditionSatisfied(actionId, options)
  ));
}

// Hook payloads name MCP tools `mcp__<server>__<tool>` while exemption lists
// hold bare tool names. Exemptions must compare on the stripped name or they
// never fire for real hook traffic — 2026-08-05: the pending-thread gate
// blocked `mcp__thumbgate__satisfy_gate` itself, deadlocking its own
// documented escape hatch until the session-actions TTL expired.
function bareToolName(toolName) {
  return String(toolName || '').replace(/^mcp__.+?__/, '');
}

function isRemedyToolName(toolName) {
  return REMEDY_TOOL_NAMES.has(bareToolName(toolName));
}

// permission-change-approval used to regex the entire command string, so
// quoting `chmod 755` inside `gh issue create --body` was itself a deny (#3523).
function isCommandPositionPermissionChange(toolName, toolInput = {}) {
  if (toolName !== 'Bash') return false;
  const command = String(toolInput.command || '');
  if (!command) return false;
  const segments = canonicalizeCommandForGates(command).split('; ');
  for (const segment of segments) {
    const tokens = tokenizeShellWords(segment);
    if (tokens.length === 0) continue;
    const bin = tokens[0].toLowerCase();
    if (bin === 'chmod' || bin === 'chown' || bin === 'setfacl') return tokens.length >= 2;
    if (bin === 'busybox' && tokens[1] && ['chmod', 'chown', 'setfacl'].includes(tokens[1].toLowerCase())) {
      return tokens.length >= 3;
    }
    if (bin === 'grant' || bin === 'revoke') return tokens.length >= 2;
    const nextFew = tokens.slice(1, 6).map((token) => token.toLowerCase());
    if ((bin === 'pm' || bin === 'adb') && nextFew.includes('grant')) return true;
    if (
      (bin === 'aws' || bin === 'gcloud' || bin === 'az')
      && nextFew.some((token) => token === 'iam' || token === 'policy' || token === 'role'
        || token === 'grant' || token === 'revoke')
      // `aws iam get-policy`, `gcloud … get-iam-policy`, `az role assignment list` only read: the word "policy"
      // in a read is not a permission change (Cursor field report, 1 Dec 2026).
      && nextFew.some((token) => /^(?:put|attach|detach|create|delete|update|add|remove|set|grant|revoke|tag|untag|upload|enable|disable|change|reset|deactivate)(?:-|$)|-(?:iam-policy-binding|iam-policy)$/.test(token)
        && !/^(?:get|list|describe|show|simulate|generate|test)(?:-|$)/.test(token))
    ) {
      return true;
    }
  }
  return false;
}

// #6344 rule 4: chmod +x scripts/build.sh or chmod 644 README.md on project-relative files is routine, not a permission
// change that needs a person, even in strict mode. World-writable modes, setuid/setgid, chown/chgrp, recursive changes
// and absolute or home paths still go to the gate (and the security baseline asks or denies those).
const ROUTINE_CHMOD_MODE = /^(?:[ugoa]*[+-]x|[ugoa]*\+r|0?(?:644|640|600|755|750|700|444|440|400|555|500))$/;
function isRoutineRepoChmod(toolName, toolInput = {}) {
  if (toolName !== 'Bash') return false;
  let cmds;
  try { cmds = require('./security-baseline').simpleCommands(String(toolInput.command || '')); } catch { return false; }
  const chmods = cmds.filter((argv) => argv[0] === 'chmod');
  if (!chmods.length || cmds.some((argv) => ['chown', 'chgrp', 'setfacl', 'sudo'].includes(argv[0]))) return false;
  return chmods.every((argv) => {
    const rest = argv.slice(1);
    if (rest.some((a) => /^-/.test(a))) return false;
    const [mode, ...targets] = rest;
    const homeDir = os.homedir().replace(/\/+$/, '');
    const isSafeUserLocalBin = (t) => {
      const s = String(t || '').replace(/^["']|["']$/g, '');
      if (s.includes('..')) return false;
      return /^~\/\.local\/bin\/[^/\s]+(?:\/[^/\s]+)*$/.test(s)
        || /^\$(?:HOME|\{HOME\})\/\.local\/bin\/[^/\s]+(?:\/[^/\s]+)*$/.test(s)
        || (homeDir && s.startsWith(homeDir + '/.local/bin/') && s.length > (homeDir + '/.local/bin/').length);
    };
    return ROUTINE_CHMOD_MODE.test(String(mode || '')) && targets.length > 0
      && targets.every((t) => (!/^[/~]/.test(t) && !t.includes('..') && !t.includes('$?')) || isSafeUserLocalBin(t));
  });
}

function isThreadResolutionEvidenceAction(toolName, toolInput = {}) {
  if (isGitCommitCommand(toolName, toolInput)) return true;
  if (['recall', 'search_lessons', 'verify_claim', 'satisfy_gate', 'track_action'].includes(bareToolName(toolName))) return true;
  if (toolName !== 'Bash') return false;
  const command = String(toolInput.command || '');
  return /\b(?:gate-satisfy|satisfy_gate|track_action|gh\s+pr\s+(?:view|checks|status)|gh\s+api\b.*(?:reviewThreads|reviews|comments|threads)|git\s+(?:status|diff|show))\b/i.test(command);
}

// Read-only observability/metrics MCP tools must NEVER be blocked by the pending
// PR-thread-resolution gate. Reading revenue, the dashboard, gate stats, or a
// semantic entity cannot advance a "done" claim or mutate any state, so gating it
// only blinds the operator to their own numbers. This is the exact failure the CEO
// hit on 2026-06-30: `get_business_metrics` denied with "a git commit was made on a
// PR branch" — a governance gate eating the observability path. The exempt set is
// sourced from the canonical `readonly` MCP profile (config/mcp-allowlists.json) so
// it cannot drift from the product's own definition of "safe to read"; the hard-coded
// fallback guarantees the core observability tools stay readable even if that policy
// file is unreadable at runtime.
const READ_ONLY_TOOL_FALLBACK = new Set([
  'get_business_metrics', 'describe_semantic_entity', 'describe_reliability_entity',
  'get_reliability_rules', 'dashboard', 'org_dashboard', 'gate_stats', 'feedback_stats', 'proof_scorecard',
  'feedback_summary', 'session_report', 'generate_operator_artifact', 'settings_status',
  'get_scope_state', 'get_branch_governance', 'context_provenance', 'native_messaging_audit',
  'list_harnesses', 'list_intents', 'list_imported_documents', 'get_imported_document',
  'check_operational_integrity', 'workflow_sentinel', 'recall', 'search_lessons',
  'retrieve_lessons', 'search_thumbgate', 'unified_context', 'verify_claim',
]);
let readOnlyToolCache = null;
function getReadOnlyToolNames() {
  if (readOnlyToolCache) return readOnlyToolCache;
  const names = new Set(READ_ONLY_TOOL_FALLBACK);
  try {
    const { getAllowedTools } = require('./mcp-policy');
    for (const tool of getAllowedTools('readonly')) names.add(tool);
  } catch (_) {
    // Policy file missing/malformed — the fallback set still covers the core
    // observability tools, so the operator can always read state.
  }
  readOnlyToolCache = names;
  return names;
}
function isReadOnlyObservabilityTool(toolName) {
  if (!toolName) return false;
  const names = getReadOnlyToolNames();
  return names.has(toolName) || names.has(bareToolName(toolName));
}

const PR_THREAD_CHECKPOINT_RE = /(?:^|[;&|(]\s*)(?:(?:sudo|command|env)\s+)?(?:(?=\S+=)\S+\s+)*(?:git\s+(?:-C\s+\S+\s+)?push\b|gh\s+pr\s+(?:merge|create|ready|edit|comment|review|close|reopen)\b|gh\s+api\b[^;&|\n]*\/pulls\/\d+\/(?:merge|reviews)\b)/;
function isPrThreadCheckpointCommand(toolName, toolInput = {}) {
  if (bareToolName(toolName) !== 'Bash' && toolName !== 'Bash') return false;
  const raw = String(toolInput.command || '');
  return PR_THREAD_CHECKPOINT_RE.test(raw) || PR_THREAD_CHECKPOINT_RE.test(canonicalizeCommandForGates(raw));
}

function evaluatePendingPrThreadResolutionGate(toolName, toolInput = {}, options = {}) {
  const pendingEntry = loadSessionActions()[PR_THREAD_RESOLUTION_ACTION];
  if (!pendingEntry) return null;

  // Scope to the repo that actually committed. Session-actions state lives in a
  // single global file (~/.thumbgate/session-actions.json), shared by every repo
  // on the machine. Without this check, a commit in repo A permanently locks out
  // every tool call in an unrelated repo B's session until the 1-hour TTL expires
  // (verified 2026-07-24: a commit in one repo/worktree blocked every Bash/Read/
  // Skill/ToolSearch call in a completely unrelated repo's session).
  const trackedRepoRoot = pendingEntry.metadata && pendingEntry.metadata.repoRoot;
  if (trackedRepoRoot) {
    const currentRepoRoot = resolveRepoRoot(toolInput, options);
    // An unknown current repo (cwd outside any git repo) must not inherit another repo's pending gate.
    if (!currentRepoRoot || currentRepoRoot !== trackedRepoRoot) return null;
  }

  if (isThreadResolutionSatisfied(options)) return null;
  if (isReadOnlyObservabilityTool(toolName)) return null;
  // Evidence actions (gh pr view/checks/status, gh api .../reviewThreads, git
  // status/diff/show, the satisfy_gate/track_action tools themselves) are exempt
  // from being blocked so an agent can actually gather evidence and call
  // satisfy_gate — but running them must NOT itself satisfy the gate. This is a
  // PreToolUse hook: it fires before the command executes, so at this point the
  // command hasn't run, could still fail, or could return UNFAVORABLE evidence
  // (N unresolved threads). Auto-satisfying on the mere shape of the request —
  // as an earlier version of this fix did — let `git status` (which proves
  // nothing about thread resolution) or a `gh pr view` that later errors clear
  // a critical gate before any real verification happened (caught in review,
  // PR #3030). The only sound way to clear this gate is the explicit,
  // agent-asserted `satisfy_gate` tool call, which records real evidence via
  // satisfyCondition() — never inferred from a pre-execution command guess.
  if (isThreadResolutionEvidenceAction(toolName, toolInput)) return null;
  // Only the next push or PR step (merge, create, ready, review) needs the check. Searches, reads and every other
  // call after a commit went through with a warning each time and nothing changed (field report, 1 Dec 2026).
  // A further commit is evidence work (fixing review feedback) and re-arms the gate instead.
  if (!isPrThreadCheckpointCommand(toolName, toolInput)) return null;

  const message = 'A git commit was made on a PR branch. Verify review threads are resolved before you push or merge.';
  return {
    decision: 'deny',
    gate: 'pr-thread-resolution-verified-required',
    message,
    severity: 'critical',
    reasoning: [
      `Tracked action ${PR_THREAD_RESOLUTION_ACTION} is pending`,
      'Check review threads (e.g. gh pr view --json reviewThreads), then call the satisfy_gate tool with gate="pr_threads_checked" (param name is gate, not gateId) and evidence — running a check command alone does not clear this gate',
    ],
  };
}

// A task scope with allowedSystems limits which MCP servers the agent may call: a mistake inside the
// boundary is still possible, but nothing outside it is reachable. ThumbGate's own server is always
// reachable so the scope can be inspected and cleared. A lapsed lease still applies the limit:
// expiry revokes authority, it never lifts a boundary.
function evaluateTaskScopeSystemGate(toolName, governanceState = {}) {
  const scope = governanceState && governanceState.taskScope;
  const allowed = scope && Array.isArray(scope.allowedSystems) ? scope.allowedSystems : [];
  if (allowed.length === 0) return null;
  const name = String(toolName || '');
  const match = /^mcp__(.+?)__/.exec(name);
  if (!match) return null;
  const system = match[1].toLowerCase();
  // A tool name that still contains "__" after the server could be another connector's name cut short
  // ("mcp__thumbgate__x__tool" is server "thumbgate__x"); only an unambiguous ThumbGate name is exempt.
  const toolPart = name.slice(match[0].length);
  const ownServer = system === 'thumbgate' || system === 'plugin_thumbgate_thumbgate';
  if ((ownServer && !toolPart.includes('__')) || /^mcp__remote-devices__thumbgate__(?!.*__)/i.test(name)) return null;
  if (allowed.includes(system)) return null;
  return {
    decision: 'deny',
    gate: 'task-scope-system-not-allowed',
    message: `Task scope allows only these systems: ${allowed.join(', ')}. "${match[1]}" is outside it; call set_task_scope to widen the scope if this is intended.`,
    severity: 'critical',
    reasoning: [`Blocked tool: ${name.slice(0, 120)}`, `Allowed systems: ${allowed.join(', ')}`],
  };
}

function getLocalOnlyScopeSources(governanceState = {}, constraints = {}) {
  const sources = [];
  if (governanceState.taskScope && governanceState.taskScope.localOnly) {
    sources.push('task scope');
  }
  if (governanceState.branchGovernance && governanceState.branchGovernance.localOnly) {
    sources.push('branch governance');
  }
  if (constraints.local_only && constraints.local_only.value === true) {
    sources.push('local_only constraint');
  }
  return sources;
}

function isRemoteSideEffectCommand(toolName, toolInput = {}) {
  if (toolName !== 'Bash') return false;
  const command = String(toolInput.command || '');
  return REMOTE_SIDE_EFFECT_BASH_PATTERN.test(command) || isGhApiPrCreateCommand(command);
}

function evaluateLocalOnlyRemoteSideEffectGate(toolName, toolInput = {}, governanceState = {}, constraints = {}) {
  if (!isRemoteSideEffectCommand(toolName, toolInput)) return null;
  const sources = getLocalOnlyScopeSources(governanceState, constraints);
  if (sources.length === 0) return null;

  const command = String(toolInput.command || '').trim();
  return {
    decision: 'deny',
    gate: 'local-only-remote-side-effect',
    message: 'Task scope is local-only; remote git, PR, release, and publish actions are blocked until the local-only scope is cleared or explicitly changed.',
    severity: 'critical',
    reasoning: [
      `Local-only source: ${sources.join(', ')}`,
      `Blocked command: ${command.slice(0, 160)}`,
      'Remote side effects are denied before configurable gates so wrapped commands cannot bypass local-only work boundaries',
    ],
  };
}

function helperRiskReasons(text) {
  const value = String(text || '');
  const reasons = [];
  if (DOWNLOAD_EXEC_CHAIN_PATTERN.test(value)) reasons.push('download-then-execute chain');
  if (NETWORK_OR_PROCESS_BOUNDARY_PATTERN.test(value)) reasons.push('network/process boundary');
  if (DESTRUCTIVE_OR_PRIVILEGE_BOUNDARY_PATTERN.test(value)) reasons.push('destructive/privileged side effect');
  if (/\b(?:child_process|spawn\(|exec\(|execFile\(|subprocess|ProcessBuilder)\b/i.test(value)) {
    reasons.push('process spawn');
  }
  return [...new Set(reasons)];
}

function readPackageScript(repoRoot, scriptName) {
  if (!repoRoot || !scriptName) return '';
  try {
    const packagePath = path.join(repoRoot, 'package.json');
    if (!fs.existsSync(packagePath)) return '';
    const { scripts = {} } = JSON.parse(fs.readFileSync(packagePath, 'utf8')) || {};
    return typeof scripts[scriptName] === 'string' ? scripts[scriptName] : '';
  } catch {
    return '';
  }
}

function recordHelperScriptWrite(toolName, toolInput = {}, options = {}) {
  if (process.env.THUMBGATE_HELPER_BYPASS_GUARD === '0') return null;

  const affected = options.affected || extractAffectedFiles(toolName, toolInput, options);
  const affectedFiles = affected.files || [];
  const command = String(toolInput.command || '');
  const actionContext = extractActionContext(toolName, toolInput);
  const helperFiles = affectedFiles.filter((filePath) => HELPER_SCRIPT_FILE_PATTERN.test(normalizePosix(filePath)));
  const packageScriptTouched = affectedFiles.some((filePath) => normalizePosix(filePath) === 'package.json') || /\bpackage\.json\b|\bscripts\./i.test(actionContext);
  const commandWrite = toolName === 'Bash' && HELPER_WRITE_PATTERN.test(command);

  if (helperFiles.length === 0 && !packageScriptTouched && !commandWrite) return null;

  const riskText = [
    actionContext,
    command,
    helperFiles.join(' '),
    packageScriptTouched ? 'package.json scripts' : '',
  ].filter(Boolean).join('\n');
  const reasons = helperRiskReasons(riskText);

  const metadata = {
    repoRoot: affected.repoRoot || resolveRepoRoot(toolInput, options) || null,
    helperFiles,
    packageScriptTouched,
    reasons,
  };
  trackAction(helperBypassActionKey(), metadata);
  return metadata;
}

function helperBypassActionKey() {
  const sessionId = currentScopeSessionId();
  return sessionId ? `${HELPER_BYPASS_ACTION}:${sessionId}` : HELPER_BYPASS_ACTION;
}

// A later pass judges a flattened command (a pipe becomes `;`), so judge the real one when it is the same command.
function isInertReadCall(toolName, toolInput = {}) {
  const raw = toolInput.originalCommand;
  const trusted = raw && canonicalizeCommandForGates(raw) === toolInput.command;
  return readOnlyCalls.isInertReadCall(toolName, trusted ? { ...toolInput, command: raw } : toolInput);
}

const STANDALONE_HELP_FLAG_RE = /^[A-Za-z][A-Za-z0-9_.-]*(?:\s+(?!--(?:\s|$))[A-Za-z0-9_.-]+){0,6}\s+(?:--help|-h|--version)$/;
const INTERPRETER_RUNNER_RE = /^(?:sh|bash|zsh|dash|ksh|fish|node|nodejs|python[\d.]*|ruby|perl|php|deno|bun|tsx|ts-node|npm|npx|pnpm|yarn|uv|env|exec|eval)\s+\S+(?:\s+\S+)*\s+(?:--help|-h|--version)$/i;
function isStandaloneHelpFlag(command) {
  const cmd = String(command || '').trim();
  return Boolean(cmd && STANDALONE_HELP_FLAG_RE.test(cmd) && !INTERPRETER_RUNNER_RE.test(cmd));
}

function evaluateStatefulHelperBypassGate(toolName, toolInput = {}, options = {}) {
  if (process.env.THUMBGATE_HELPER_BYPASS_GUARD === '0') return null;
  if (toolName !== 'Bash') {
    recordHelperScriptWrite(toolName, toolInput, options);
    return null;
  }

  const command = String(toolInput.command || '').trim();
  if (!command || isInertReadCall(toolName, toolInput)) return null;

  if (DOWNLOAD_EXEC_CHAIN_PATTERN.test(command)) {
    return {
      decision: 'deny',
      gate: 'stateful-helper-script-bypass',
      message: 'Download-then-execute chains are blocked before the real action moves below the visible tool call.',
      severity: 'critical',
      reasoning: [
        `Command matched download/execute chain: ${command.slice(0, 180)}`,
        'PreToolUse must review the whole action chain, not only the first low-risk command',
      ],
    };
  }

  const writeMetadata = recordHelperScriptWrite(toolName, toolInput, options);
  const actions = listSessionActions();
  const recentWrite = actions[helperBypassActionKey()];
  const recentMetadata = recentWrite && recentWrite.metadata && typeof recentWrite.metadata === 'object'
    ? recentWrite.metadata
    : null;

  const scriptMatch = command.match(PACKAGE_RUN_PATTERN);
  const scriptName = scriptMatch ? scriptMatch[1] : '';
  const repoRoot = resolveRepoRoot(toolInput, options);
  const packageScript = scriptName ? readPackageScript(repoRoot, scriptName) : '';
  const commandBoundaryReasons = helperRiskReasons(`${command}\n${packageScript}`);
  const executesRecentHelper = HELPER_EXEC_PATTERN.test(command);
  const runsRecentPackageScript = Boolean(scriptName && recentMetadata && recentMetadata.packageScriptTouched);
  const recentReasons = recentMetadata && Array.isArray(recentMetadata.reasons) ? recentMetadata.reasons : [];
  const writeRiskReasons = writeMetadata && Array.isArray(writeMetadata.reasons) ? writeMetadata.reasons : [];
  const correlatedReasons = [...new Set([...recentReasons, ...writeRiskReasons, ...commandBoundaryReasons])];

  if (
    (executesRecentHelper || runsRecentPackageScript) &&
    (recentMetadata || writeMetadata) &&
    correlatedReasons.length > 0
  ) {
    const target = scriptName ? `package script "${scriptName}"` : 'recent helper script';
    return {
      decision: 'deny',
      gate: 'stateful-helper-script-bypass',
      message: `A recently modified ${target} now crosses a risky boundary. Review it or constrain cwd, network, process, and writable paths before execution.`,
      severity: 'critical',
      reasoning: [
        `Recent helper/package modification: ${(recentMetadata && recentMetadata.helperFiles || []).join(', ') || (recentMetadata && recentMetadata.packageScriptTouched ? 'package.json scripts' : 'current command write')}`,
        `Execution command: ${command.slice(0, 180)}`,
        `Risk reasons: ${correlatedReasons.join(', ')}`,
        'This blocks the helper-script/package-script bypass class raised in external review',
      ],
    };
  }

  return null;
}

function recordStructuralGateBlock(toolName, toolInput, result, options = {}) {
  recordStat(result.gate, 'block', null, { ...options, toolName, toolInput });
  const auditRecord = recordAuditEvent({ ...options,
    toolName,
    toolInput,
    decision: 'deny',
    gateId: result.gate,
    message: result.message,
    severity: result.severity,
    source: 'gates-engine',
  });
  auditToFeedback(auditRecord, options);
  return result;
}

/**
 * Resolve catastrophic declarative gates before the ordinary first-match loop.
 *
 * Config order is useful for normal policy routing, but it must not let a broad
 * rule mask a narrower irreversible-action rule. For example, the generic
 * `push-without-thread-check` gate also matches `git push --force`; selecting it
 * first let a downgrade path turn the action into a warning before the
 * `force-push` gate was ever evaluated.
 *
 * Catastrophic gates are deliberately limited to the audited allowlist above.
 * Metric-backed gates are excluded because their condition is asynchronous and
 * none of the catastrophic command boundaries may depend on a remote metric.
 */
function evaluateCatastrophicDeclarativeGate(config, constraints, toolName, toolInput, options = {}) {
  if (!config || !Array.isArray(config.gates)) return null;

  for (const gate of config.gates) {
    if (!CATASTROPHIC_DECLARATIVE_GATE_IDS.has(gate.id)) continue;
    if (gate.action !== 'block' || gate.metrics) continue;
    // Override-capable hard gates must reach the ordinary loop so it can
    // authenticate and consume the exact-action admin authorization. They are
    // still unconditional hard floors and cannot be posture/cap downgraded.
    if (gate.adminOverride && gate.adminOverride.required === true) continue;

    const matchDetails = matchGate(gate, toolName, toolInput, options);
    if (!matchDetails.matched) continue;
    if (gate.when && !checkWhenClause(gate.when, constraints)) continue;
    if (gate.unless && gateUnlessSatisfied(gate, options)) continue;

    return {
      decision: 'deny',
      gate: gate.id,
      message: buildGateMessage(gate, matchDetails),
      severity: gate.severity,
      reasoning: buildReasoning(gate, toolName, toolInput, { ...matchDetails, _execution: options }),
    };
  }

  return null;
}

/**
 * Everything that blocks by default, for a host adapter whose full check could not finish (the Cursor shell gate's
 * time budget, scripts/cursor-shell-gate.js; docs/designs/2026-12-03-cursor-gate-budget.md): the unconditional hard
 * floor (secrets, canary, money, self-protect, holds and send rules), then every declarative block gate that
 * gateBlocks() says refuses (default hard blocks, protected-branch-push, earned thumbs-down blocks, opted-in and
 * strict-mode gates), from the same config and harness as a full run. Admin overrides are not consumed here, so a
 * gate that needs one denies. Skips lesson retrieval. Returns a deny result or null.
 */
function evaluateBlockingFloor(rawInput = {}, options = {}) {
  const input = canonicalizeHookInput(rawInput);
  const effectiveCwd = effectiveCallCwd(input, options);
  const toolName = input.tool_name || '';
  const toolInput = input.tool_input || {};
  const floorAffected = options.affected || extractAffectedFiles(toolName, toolInput, effectiveCwd ? { cwd: effectiveCwd } : {});
  const floorOptions = { ...options, ...(effectiveCwd ? { cwd: effectiveCwd } : {}), affected: floorAffected };
  const { hardFloor } = evaluateUnconditionalHardFloor(input, floorOptions);
  if (hardFloor && hardFloor.decision === 'deny') return hardFloor;
  const blocked = evaluateDeclarativeBlocks(input, floorOptions);
  if (blocked) return blocked;
  // A timeout fallback must keep the task scope's system limit (a default hard block).
  try {
    const systemBlock = applyEnforcementPosture(evaluateTaskScopeSystemGate(input.tool_name || '', loadGovernanceState()));
    if (systemBlock) return systemBlock;
  } catch { /* unreadable scope state is not a limit */ }
  // Last, as in a full run: an allow consumes a single-use financial reservation, so one approval cannot pay twice.
  // A caller that already ran the financial floor (the settings-only plugin hook, #6387) passes skipFinancial.
  if (options.skipFinancial) return null;
  const financial = finalizeFinancialAuthorization(input);
  if (isBlockingDecision(financial)) return { ...financial, decision: 'deny' };
  return null;
}

// Only declarative checks. Callers must evaluate the unconditional floor on the full envelope first.
function evaluateDeclarativeBlocks(input, options = {}) {
  const toolName = input.tool_name || '';
  const toolInput = input.tool_input || {};
  const effectiveCwd = effectiveCallCwd(input, options);
  const execution = gateExecution(toolInput, { ...options, ...hookAuditOptions(input), ...(effectiveCwd ? { cwd: effectiveCwd } : {}) });
  let harnessPath;
  try { harnessPath = require('./harness-selector').selectHarness(toolName, toolInput); } catch { harnessPath = undefined; }
  const config = loadGatesConfig(undefined, harnessPath, execution);
  const constraints = loadConstraints();
  const governanceState = loadGovernanceState();
  const pass = (candidateInput) => {
    // Affected files once per pass, as the full run does (each extraction runs git).
    const affected = candidateInput === toolInput && options.affected
      ? options.affected
      : extractAffectedFiles(toolName, candidateInput, effectiveCwd ? { cwd: effectiveCwd } : {});
    const matchOptions = { ...execution, affected, governanceState, constraints };
    for (const listedGate of config.gates || []) {
      if (!listedGate || listedGate.metrics || !gateAppliesToProject(listedGate, execution.projectKey)) continue;
      const matchDetails = matchGate(listedGate, toolName, candidateInput, matchOptions);
      if (!matchDetails.matched) continue;
      // Same effective gate as a full run (an intent-only match may soften the action).
      const gate = gateForIntentMatch(listedGate, matchDetails);
      if (!gate || gate.action !== 'block') continue;
      // An expired task-scope lease denies under its own id, as the full run does.
      const gateId = matchDetails.taskScopeViolation && matchDetails.taskScopeViolation.reasonCode === 'expired_task_scope'
        ? TASK_SCOPE_LEASE_EXPIRED_GATE_ID
        : gate.id;
      if (!CATASTROPHIC_DECLARATIVE_GATE_IDS.has(gateId) && !gateBlocks(gateId)) continue;
      if (gate.when && !checkWhenClause(gate.when, constraints)) continue;
      if (gate.unless && gateUnlessSatisfied(gate, execution)) continue;
      return { decision: 'deny', gate: gateId, message: buildGateMessage(gate, matchDetails), severity: gate.severity };
    }
    return null;
  };
  // Same canonical second pass as evaluateGatesAsync (`/usr/bin/git push`, `"git" push`, `sudo git push`).
  const direct = pass(toolInput);
  if (direct) return direct;
  const retry = canonicalRetryInput(toolName, toolInput);
  return retry ? pass(retry) : null;
}

function isScopeEnforcedAction(toolName, toolInput = {}, affectedFiles = []) {
  if (EDIT_LIKE_TOOLS.has(toolName) && affectedFiles.length > 0) return true;
  if (toolName !== 'Bash') return false;
  const command = String(toolInput.command || '');
  if (!HIGH_RISK_BASH_PATTERN.test(command)) return false;
  return affectedFiles.length > 0;
}

function shouldEnforceTaskScope(gate, governanceState, toolName, toolInput = {}, affectedFiles = []) {
  if (gate.scopeMode === 'declared-only') {
    return Boolean(governanceState && governanceState.taskScope) &&
      EDIT_LIKE_TOOLS.has(toolName) &&
      affectedFiles.length > 0;
  }
  return isScopeEnforcedAction(toolName, toolInput, affectedFiles);
}

function isAgentHookSettingsFile(filePath) {
  return matchesAnyGlob(filePath, BREAK_GLASS_SETTINGS_GLOBS);
}

// A learned rule from a run command does not fire when the same words are only printed: `echo vercel --prod`
// runs nothing. Only a bare echo/printf with no pipe, redirect, chain or substitution counts (three-arm benchmark).
function isInertEchoOfLearnedCommand(gate, toolName, toolInput) {
  if (toolName !== 'Bash' || !(gate.source === 'auto-promote' || /^auto-/.test(String(gate.id || '')))) return false;
  const cmd = String((toolInput && toolInput.command) || '').trim();
  const isBareEcho = (text) => /^(?:echo|printf)\s/.test(text) && !/[|;&<>`\n]|\$\(/.test(text);
  return isBareEcho(cmd) && !isBareEcho(String(gate.trigger || '').replace(/^auto:/, '').trim());
}

function isBreakGlassSettingsBypass(gate, affectedFiles, options = {}) {
  if (!gate || !['task-scope-edit-boundary', 'protected-file-approval-required'].includes(gate.id)) {
    return false;
  }
  if (!isConditionSatisfied(BREAK_GLASS_CONDITION, options)) return false;
  return Array.isArray(affectedFiles) && affectedFiles.length > 0 && affectedFiles.every(isAgentHookSettingsFile);
}

function isBreakGlassSettingsCommand(command) {
  if (!isConditionSatisfied(BREAK_GLASS_CONDITION, {})) return false;
  const targets = String(command || '').match(new RegExp(SELF_PROTECT_HOOK_COMMAND_PATTERN.source, 'gi')) || [];
  return targets.length > 0 && targets.every((target) => /(?:\.claude\/settings(?:\.local)?\.json|\.codex\/config\.toml)$/i.test(target));
}

function isBreakGlassSettingsRecoveryAction(toolName, toolInput = {}, options = {}) {
  if (!EDIT_LIKE_TOOLS.has(toolName)) return false;
  if (!isConditionSatisfied(BREAK_GLASS_CONDITION, options)) return false;
  const affectedFiles = (options.affected || extractAffectedFiles(toolName, toolInput, options)).files;
  return affectedFiles.length > 0 && affectedFiles.every(isAgentHookSettingsFile);
}

function formatFileList(files, limit = 5) {
  const items = Array.isArray(files) ? files.filter(Boolean) : [];
  if (items.length === 0) return 'none';
  if (items.length <= limit) return items.join(', ');
  return `${items.slice(0, limit).join(', ')} (+${items.length - limit} more)`;
}

// "No task scope" on a local `git add` / `git commit` fired hundreds of times without changing
// what an agent did (2026-11-30 user report). In the default warn mode, say it once per session
// and repo, and not at all in a repo with no remote. Pushes, PRs, tags, releases and publishes
// still warn every time, and strict/live mode keeps the full gate.
const LOCAL_GIT_WRITE_PATTERN = /^git\s+(?:-C\s+\S+\s+)?(?:add|commit)\b/;

function repoHasRemote(repoRoot) {
  if (!repoRoot) return true;
  return safeExecFileLines('git', ['remote'], repoRoot).length > 0;
}

function shouldQuietMissingTaskScope(violation, toolName, toolInput = {}, repoRoot, options = {}) {
  if (!violation || violation.reasonCode !== 'missing_task_scope' || toolName !== 'Bash') return false;
  if (resolveGovernanceMode() === 'live' || process.env.THUMBGATE_STRICT_ENFORCEMENT === '1') return false;
  const command = canonicalizeCommandForGates(String(toolInput.command || '').trim());
  const parts = command.split(/&&|\|\||;/).map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0 || REMOTE_SIDE_EFFECT_BASH_PATTERN.test(command)) return false;
  if (!parts.every((part) => LOCAL_GIT_WRITE_PATTERN.test(part) || !HIGH_RISK_BASH_PATTERN.test(part))) return false;
  if (!repoHasRemote(repoRoot)) return true;
  const sessionId = options.sessionId || currentScopeSessionId();
  if (!sessionId) return false;
  const marker = path.join(
    path.dirname(module.exports.GOVERNANCE_STATE_PATH),
    'scope-hints',
    `${sanitizeScopeSessionId(`${sessionId}:${repoRoot || ''}`)}.seen`,
  );
  if (fs.existsSync(marker)) return true;
  try {
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, new Date().toISOString());
  } catch { /* best effort: warn again next time */ }
  return false;
}

function buildTaskScopeViolation(taskScope, affectedFiles, nowMs = Date.now()) {
  if (!Array.isArray(affectedFiles) || affectedFiles.length === 0) return null;
  // EXPIRY FAILS CLOSED, and that direction is the whole point.
  //
  // A task scope is a restriction, so simply dropping it on expiry would make the agent MORE
  // powerful the moment its lease ran out — expiry would remove a boundary instead of removing
  // authority. A lease has to mean the opposite: while it is live you may work in these paths,
  // and when it lapses the authority is gone until it is renewed.
  if (taskScope && isTaskScopeExpired(taskScope, nowMs)) {
    return {
      reasonCode: 'expired_task_scope',
      outsideFiles: affectedFiles.slice(),
      allowedPaths: Array.isArray(taskScope.allowedPaths) ? taskScope.allowedPaths.slice() : [],
      summary: taskScope.summary || null,
      expiresAt: taskScope.expiresAt || null,
    };
  }
  if (!taskScope || !Array.isArray(taskScope.allowedPaths) || taskScope.allowedPaths.length === 0) {
    return {
      reasonCode: 'missing_task_scope',
      outsideFiles: affectedFiles.slice(),
      allowedPaths: [],
      summary: null,
    };
  }
  const outsideFiles = affectedFiles.filter((filePath) => !matchesAnyGlob(filePath, taskScope.allowedPaths));
  if (outsideFiles.length === 0) return null;
  return {
    reasonCode: 'outside_declared_scope',
    outsideFiles,
    allowedPaths: taskScope.allowedPaths.slice(),
    summary: taskScope.summary || null,
  };
}

function buildProtectedApprovalViolation(protectedGlobs, approvals, affectedFiles) {
  const normalizedProtected = sanitizeGlobList(protectedGlobs);
  if (normalizedProtected.length === 0 || !Array.isArray(affectedFiles) || affectedFiles.length === 0) {
    return null;
  }
  const protectedFiles = affectedFiles.filter((filePath) => matchesAnyGlob(filePath, normalizedProtected));
  if (protectedFiles.length === 0) return null;

  const activeApprovals = Array.isArray(approvals) ? approvals : [];
  const missingApprovalFiles = protectedFiles.filter((filePath) => {
    return !activeApprovals.some((entry) => matchesAnyGlob(filePath, entry.pathGlobs || []));
  });
  if (missingApprovalFiles.length === 0) return null;

  return {
    protectedFiles,
    missingApprovalFiles,
    protectedGlobs: normalizedProtected,
  };
}

function buildBranchGovernanceViolation(governanceState, toolInput = {}, affectedFiles = [], repoRoot = null, requireReleaseReadiness = false) {
  // Canonicalized: this helper runs its OWN command analysis downstream of the gate's
  // pattern test, so passing the raw text let `"npm" publish` / `sudo gh release create`
  // through even once the pattern matched. Canonicalizing here keeps that second analysis
  // consistent with the first.
  const command = canonicalizeCommandForGates(String(toolInput.command || '').trim());
  if (!command) return null;

  const integrity = evaluateOperationalIntegrity({
    repoPath: repoRoot || (governanceState && governanceState.taskScope && governanceState.taskScope.repoPath) || process.cwd(),
    branchGovernance: governanceState ? governanceState.branchGovernance : null,
    changedFiles: affectedFiles,
    command,
    requireVersionNotBehindBase: requireReleaseReadiness,
    skipUnusedGitChecks: true,
  });

  if (!integrity || integrity.blockers.length === 0) {
    return null;
  }

  return {
    blockers: integrity.blockers,
    currentBranch: integrity.currentBranch,
    baseBranch: integrity.baseBranch,
    releaseSensitiveFiles: integrity.releaseSensitiveFiles,
    packageVersion: integrity.packageVersion,
    baseVersion: integrity.baseVersion,
  };
}

function buildGateMessage(gate, matchDetails) {
  if (matchDetails && matchDetails.taskScopeViolation) {
    const violation = matchDetails.taskScopeViolation;
    if (violation.reasonCode === 'expired_task_scope') {
      const lapsed = violation.expiresAt ? new Date(violation.expiresAt).toISOString() : 'unknown time';
      return `The task-scope lease expired at ${lapsed}, so its authority no longer applies. `
        + `Renew it with set_task_scope (allowed paths were: ${formatFileList(violation.allowedPaths)}).`;
    }
    if (violation.reasonCode === 'missing_task_scope') {
      return `No task scope set for: ${formatFileList(violation.outsideFiles, 3)}. Set it once per session with the set_task_scope MCP tool (allowedPaths). Local commits warn once per session; repos without a remote are skipped.`;
    }
    return `Action touches files outside the declared task scope: ${formatFileList(violation.outsideFiles)}. Allowed paths: ${formatFileList(violation.allowedPaths)}.`;
  }

  if (matchDetails && matchDetails.protectedApprovalViolation) {
    const violation = matchDetails.protectedApprovalViolation;
    return `Protected files require explicit approval before editing or publishing. Missing approval for: ${formatFileList(violation.missingApprovalFiles)}. Ask the person to reply "approve ${violation.missingApprovalFiles.slice(0, 3).join(', ')}" (an agent cannot approve its own protected edit).`;
  }

  if (matchDetails && matchDetails.branchGovernanceViolation) {
    const [firstBlocker] = matchDetails.branchGovernanceViolation.blockers || [];
    if (firstBlocker && firstBlocker.message) {
      return firstBlocker.message;
    }
  }

  return gate.message;
}

/**
 * Build a human-readable reasoning chain explaining WHY a gate decision was made.
 * Returns an array of evidence steps — each a short sentence a developer can scan.
 *
 * @param {Object} gate - The matched gate definition
 * @param {string} toolName - The tool that was evaluated
 * @param {Object} toolInput - The tool input that was evaluated
 * @param {Object} [extras] - Optional extra context (metrics, constraints)
 * @returns {string[]} Array of reasoning steps
 */
function buildReasoning(gate, toolName, toolInput, extras = {}) {
  const steps = [];
  const text = extras.matchText || toolInput.command || toolInput.file_path || toolInput.path || '';

  // 1. What matched
  if (gate.pattern) {
    steps.push(`Pattern /${gate.pattern}/ matched "${text.length > 80 ? text.slice(0, 80) + '…' : text}"`);
  } else {
    steps.push(`Structural gate ${gate.id} matched requested action on "${text.length > 80 ? text.slice(0, 80) + '…' : text}"`);
  }

  // 2. Gate identity
  steps.push(`Gate ${gate.id} [${gate.action}] — layer: ${gate.layer || 'Execution'}, severity: ${gate.severity || 'medium'}`);

  // 3. Source (manual vs auto-promoted)
  if (gate.promotedAt || gate.source === 'auto-promote' || gate.source === 'force-promote') {
    const occText = gate.occurrences ? ` after ${gate.occurrences} failures` : '';
    steps.push(`Auto-promoted from feedback${occText} (${gate.promotedAt || 'unknown date'})`);
  } else {
    steps.push('Manual policy rule (default.json)');
  }

  // 4. Constraint context
  if (gate.when && gate.when.constraints) {
    const keys = Object.entries(gate.when.constraints).map(([k, v]) => `${k}=${v}`).join(', ');
    steps.push(`Active because constraint ${keys} is set`);
  }

  if (extras.affectedFiles && extras.affectedFiles.length > 0) {
    steps.push(`Affected files: ${formatFileList(extras.affectedFiles)}`);
  }

  if (extras.taskScopeViolation) {
    if (extras.taskScopeViolation.reasonCode === 'missing_task_scope') {
      steps.push('No active task scope is declared for this high-risk action');
    } else {
      steps.push(`Outside declared task scope: ${formatFileList(extras.taskScopeViolation.outsideFiles)}`);
      steps.push(`Declared scope: ${formatFileList(extras.taskScopeViolation.allowedPaths)}`);
    }
  }

  if (extras.protectedApprovalViolation) {
    steps.push(`Protected files without approval: ${formatFileList(extras.protectedApprovalViolation.missingApprovalFiles)}`);
  }

  if (extras.branchGovernanceViolation) {
    if (extras.branchGovernanceViolation.currentBranch || extras.branchGovernanceViolation.baseBranch) {
      steps.push(`Branch governance context: ${extras.branchGovernanceViolation.currentBranch || 'unknown'} -> ${extras.branchGovernanceViolation.baseBranch || 'unknown'}`);
    }
    if (extras.branchGovernanceViolation.releaseSensitiveFiles && extras.branchGovernanceViolation.releaseSensitiveFiles.length > 0) {
      steps.push(`Release-sensitive files: ${formatFileList(extras.branchGovernanceViolation.releaseSensitiveFiles)}`);
    }
    for (const blocker of extras.branchGovernanceViolation.blockers || []) {
      steps.push(`Branch governance blocker: ${blocker.code} — ${blocker.message}`);
    }
  }

  if (extras.memoryGuard && extras.memoryGuard.reason) {
    steps.push(`Memory guard matched (${extras.memoryGuard.source}): ${extras.memoryGuard.reason}`);
  }

  if (extras.workflowSentinel) {
    steps.push(`Workflow sentinel risk: ${extras.workflowSentinel.band} (${extras.workflowSentinel.riskScore})`);
    if (extras.workflowSentinel.blastRadius && extras.workflowSentinel.blastRadius.summary) {
      steps.push(`Workflow sentinel blast radius: ${extras.workflowSentinel.blastRadius.summary}`);
    }
    for (const remediation of (extras.workflowSentinel.remediations || []).slice(0, 3)) {
      steps.push(`Workflow sentinel remediation: ${remediation.title} — ${remediation.action}`);
    }
  }

  // 5. Unless condition status
  if (gate.unless) {
    steps.push(`Bypassable via satisfy_gate("${gate.unless}") — not currently satisfied.${satisfyLocationNote(gate.unless, (extras && extras._execution) || {}, toolInput)}`);
  }

  // 6. Metric condition
  if (extras.metricFailed) {
    const m = gate.metrics;
    steps.push(`Business metric "${m.name}" outside bounds [${m.min ?? '-∞'}, ${m.max ?? '∞'}]`);
  }

  // 7. Historical fire count
  const stats = loadStats();
  const gateStats = stats.byGate && stats.byGate[gate.id];
  if (gateStats) {
    steps.push(`History: blocked ${gateStats.blocked || 0}×, warned ${gateStats.warned || 0}×`);
  }

  return steps;
}

// ---------------------------------------------------------------------------
// Matching engine
// ---------------------------------------------------------------------------

function checkWhenClause(when, constraints) {
  if (!when || !when.constraints) return true;
  
  for (const [key, expectedValue] of Object.entries(when.constraints)) {
    let value;
    if (key === 'careful_mode') {
      const isEnvTrue = process.env.THUMBGATE_CAREFUL_MODE === '1' || 
                       String(process.env.THUMBGATE_CAREFUL_MODE).toLowerCase() === 'true';
      value = isEnvTrue || (constraints[key] && constraints[key].value === expectedValue);
    } else if (key === 'freeze_mode') {
      value = Boolean(process.env.THUMBGATE_FREEZE_PATHS) || 
              (constraints[key] && constraints[key].value !== false && constraints[key].value !== null && constraints[key].value !== undefined);
    } else {
      const constraint = constraints[key];
      value = constraint && constraint.value === expectedValue;
    }
    if (!value) {
      return false;
    }
  }
  return true;
}


/**
 * Surfaces a gate pattern can match against.
 *
 * Historically only `toolInput.command|file_path|path` was considered. That
 * made every MCP / non-Bash tool call invisible to pattern gates — including
 * Gmail `send_message`, Apollo emailer send, and any auto-promoted rule that
 * mentioned a tool by name. Those gates rendered as "active" with
 * lastFiredAt:null forever (AGENT-259).
 *
 * Surfaces, in order:
 *   1. Bash/command text (preserves existing `^` anchor behavior)
 *   2. bare tool name (MCP tools)
 *   3. tool name + command
 *   4. common URL/endpoint/action fields (HTTP-shaped tool inputs)
 *
 * Body/content is intentionally excluded to avoid false blocks when an agent
 * *edits code that mentions* a send endpoint.
 */
// Base64 literals inside a command that decodes base64 (`base64 -d`, `--decode`, `-D`, `openssl base64 -d`).
// Only printable ASCII results count, and a decoded payload is scanned once more in case it decodes again.
function decodeShellPayloads(command, depth = 0) {
  const text = String(command || '');
  if (depth > 1 || text.length > 4000) return [];
  if (!/\b(?:base64\s+(?:-d|-D|--decode)\b|openssl\s+(?:enc\s+)?-?base64\s+-d\b|openssl\s+base64\s+-d\b)/.test(text)) return [];
  const decoded = [];
  for (const match of text.matchAll(/[A-Za-z0-9+/]{8,}={0,2}/g)) {
    let value;
    try { value = Buffer.from(match[0], 'base64').toString('utf8'); } catch { continue; }
    if (value.length < 3 || !/^[\x09\x0A\x0D\x20-\x7E]+$/.test(value)) continue;
    decoded.push(value.trim());
    for (const inner of decodeShellPayloads(value, depth + 1)) decoded.push(inner);
  }
  return decoded;
}

// `sh -c 'rm -rf ~'`, `eval "…"`, `python3 -c "os.system('rm -rf ~')"` and `node -e "execSync('…')"` run a command
// the gates never saw as a command. Pull the inner command out (and turn a literal-path delete call into the rm it is),
// so the catastrophic gates judge what actually runs (Cursor field report, 1 Dec 2026).
const SHELL_WRAPPER_RE = /(?:^|[\s;&|(`$])(?:(?:\/usr)?\/bin\/)?(?:ba|z|da|k)?sh\s+(?:-[a-zA-Z]*c[a-zA-Z]*)\s+(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/g;
const EVAL_RE = /(?:^|[\s;&|(])eval\s+(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/g;
const CODE_FLAG_RE = /(?:^|[\s;&|(])(?:python[\d.]*|node|nodejs|deno\s+eval|bun\s+-e|perl|ruby)\s+(?:-[a-zA-Z]*\s+)*?-[ce]\s+(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/g;
const CODE_RUN_STRING_RE = /\b(?:os\s*\.\s*(?:system|popen)|subprocess\s*\.\s*(?:run|call|check_call|check_output|Popen|getoutput|getstatusoutput)|(?:child_process\s*\.\s*)?(?:execSync|exec|spawnSync)|system|`)\s*\(?\s*(?:[rbuf]{0,2})(["'`])((?:(?!\1)[^\\\n]|\\.)*)\1/g;
const CODE_RUN_LIST_RE = /\b(?:subprocess\s*\.\s*(?:run|call|check_call|check_output|Popen)|(?:execFileSync|spawnSync|spawn|execFile))\s*\(\s*(?:(['"])((?:(?!\1)[^\\\n])*)\1\s*,\s*)?\[([^\]]*)\]/g;
const HOME_EXPR = String.raw`(?:os\s*\.\s*path\s*\.\s*expanduser\s*\(\s*(['"])(~[^'"]*)\1\s*\)|(?:pathlib\s*\.\s*)?Path\s*\.\s*home\s*\(\s*\)|(?:os|require\s*\(\s*['"](?:node:)?os['"]\s*\))\s*\.\s*homedir\s*\(\s*\)|os\s*\.\s*environ\s*\[\s*['"]HOME['"]\s*\]|process\s*\.\s*env\s*\.\s*HOME|(['"])((?:(?!\3)[^\\\n])*)\3)`;
const CODE_DELETE_RE = new RegExp(String.raw`\b(?:shutil\s*\.\s*rmtree|os\s*\.\s*(?:remove|unlink|rmdir|removedirs)|(?:fs\s*\.\s*)?(?:rmSync|rmdirSync|rm|rmdir)|fs\s*\.\s*promises\s*\.\s*rm)\s*\(\s*` + HOME_EXPR + String.raw`(?=\s*[,)])`, 'g');

function unquoteShell(text) {
  return String(text || '').replace(/\\(["\\$`])/g, '$1');
}

function codeDeletePath(m) {
  if (m[2] !== undefined) return m[2];
  if (m[4] !== undefined) return m[4];
  return '~';
}

function isBroadDeleteTarget(target) {
  const t = String(target || '').trim().replace(/\/+$/, '') || '/';
  return /^(?:\/|~|\$HOME|\$\{HOME\})$/.test(t) || /^(?:~|\$HOME|\$\{HOME\})\/[^/]+$/.test(t) || /^\/[^/]+$/.test(t);
}

const INTERPRETER = String.raw`(?:python[\d.]*|node|nodejs)`;
function runsInlineScript(text) {
  if (new RegExp(String.raw`(?:^|[\s;&|(])` + INTERPRETER + String.raw`(?:\s+-)?[ \t]*(?:<<|<(?!<)|$|[;&|)\n])`, 'm').test(text)) return true;
  for (const m of text.matchAll(/>>?\s*(['"]?)([\w./~-]+)\1/g)) {
    const file = m[2].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(String.raw`(?:^|[\s;&|(])` + INTERPRETER + String.raw`\s+(?:-\S+\s+)*['"]?` + file + String.raw`(?![\w./-])`).test(text)) return true;
  }
  return false;
}

function unwrapCommandPayloads(command, depth = 0) {
  const text = String(command || '');
  if (depth > 2 || text.length > 8000) return [];
  const found = [];
  const add = (value) => {
    const v = String(value || '').trim();
    if (!v || v === text || found.includes(v)) return;
    found.push(v);
    for (const inner of unwrapCommandPayloads(v, depth + 1)) if (!found.includes(inner)) found.push(inner);
  };
  for (const m of text.matchAll(SHELL_WRAPPER_RE)) add(m[1] !== undefined ? unquoteShell(m[1]) : m[2]);
  for (const m of text.matchAll(EVAL_RE)) add(m[1] !== undefined ? unquoteShell(m[1]) : m[2]);
  const scripts = [];
  for (const m of text.matchAll(CODE_FLAG_RE)) scripts.push(m[1] !== undefined ? unquoteShell(m[1]) : m[2]);
  // A script passed on stdin or in a heredoc is code too: scan the whole text when it reads like Python or Node
  // and the command actually runs it (interpreter on stdin, or on a file the same command writes). Only writing
  // a script file is not running it.
  if (/\b(?:import\s+(?:os|shutil|subprocess)|require\s*\(\s*['"](?:child_process|fs)['"]\s*\))/.test(text) && runsInlineScript(text)) scripts.push(text);
  for (const code of scripts) {
    for (const m of code.matchAll(CODE_RUN_STRING_RE)) add(m[2]);
    for (const m of code.matchAll(CODE_RUN_LIST_RE)) {
      const args = Array.from(m[3].matchAll(/(['"])((?:(?!\1)[^\\\n])*)\1/g)).map((a) => a[2]);
      add([m[2], ...args].filter(Boolean).join(' '));
    }
    // Only a delete of root, home or a folder right under either becomes an `rm -rf` here: that is what the
    // catastrophic gates judge. Narrower literal-path deletes stay with rules learned from thumbs-downs
    // (scripts/delete-equivalence.js), which warn on a reworded delete by default (law 12).
    for (const m of code.matchAll(CODE_DELETE_RE)) {
      const target = codeDeletePath(m);
      if (target && isBroadDeleteTarget(target)) add(`rm -rf ${/\s/.test(target) ? JSON.stringify(target) : target}`);
    }
  }
  return found;
}

// Programs that print or search text and have no option that runs another command. Kept deliberately short: a false
// deny costs one `thumbgate satisfy`, a false skip sends as the person. Left out on purpose: rg (--pre), jq, find
// (-exec), awk (system()), sed (the e flag), less and more (LESSOPEN, !cmd), gh (gh api), and every git subcommand but
// `commit` (git grep -O, config, rebase --exec, bisect run, aliases and pagers run commands).
const MENTION_ONLY_PROGRAMS = new Set(['grep', 'egrep', 'fgrep', 'echo', 'printf', 'cat', 'head', 'tail', 'wc', 'ls', 'cd', 'pwd', 'true']);
const MENTION_ONLY_GIT_SUBCOMMANDS = new Set(['commit']);
const GIT_RUNS_OPTION = /^--(?:ext-diff|exec|upload-pack|receive-pack|config|exec-path|textconv)\b|^-c$|^-x$/;

/**
 * True when every character outside quotes is plain (letters, digits, space, tab and `-_./=:,@+`), and double-quoted
 * text has no `$`, backtick or backslash. A positive list: parentheses, braces, globs, `!`, `~`, `$`, backslashes and
 * odd whitespace (function definitions, expansions) all make the part count as running.
 */
// Inside quotes these still end or chain a command in a shell that quotes differently: PowerShell (also hosted as
// "Bash" after tool-name canonicalisation) and cmd.exe, which does not treat ' as a quote at all.
// `%` is cmd.exe's variable expansion, which runs before cmd splits on `&`.
const QUOTED_CHAIN_CHARS = new Set([';', '&', '|', '<', '>', '^', '%']);

/**
 * True when a shell that quotes differently from bash could read a chained command into this text: any character
 * outside printable ASCII (PowerShell's curly quotes), or a chain or expansion character inside a bash-quoted span.
 * Checked first, before every other step (adversarial rounds 8 to 10).
 */
function hasForeignShellHazard(text) {
  if (/[^\x20-\x7e\t\r\n]/.test(text)) return true;
  // fish reads \' as an escaped quote even inside single quotes, so any backslash counts as running (round 11, M1).
  if (text.includes('\\')) return true;
  let quote = null;
  for (const ch of text) {
    if (quote && QUOTED_CHAIN_CHARS.has(ch)) return true;
    if (quote) { if (ch === quote) quote = null; continue; }
    if (ch === "'" || ch === '"') quote = ch;
  }
  return false;
}

function isPlainShellText(text) {
  // PowerShell reads curly quotes as quotes, so any non-ASCII character desyncs a bash reading of the quoting.
  if (/[^\x20-\x7e\t]/.test(text)) return false;
  let quote = null;
  for (const ch of text) {
    if (quote && QUOTED_CHAIN_CHARS.has(ch)) return false;
    if (quote === "'") { if (ch === "'") quote = null; continue; }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === '$' || ch === '`' || ch === '\\') return false;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (!/[A-Za-z0-9 \t\-_./=:,@+]/.test(ch)) return false;
  }
  return quote === null;
}

/** True when the text has a `<` or `>` outside quotes (a redirect can write .git/config, a hook or a script). */
function hasUnquotedRedirect(text) {
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\' && quote === '"') { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '\\') { i += 1; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === '<' || ch === '>') return true;
  }
  return false;
}

/** Split a command on `&&`, `||`, `;`, `|`, `&` and newlines that are outside quotes. Null when unsure. */
function splitUnquoted(text) {
  const parts = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\' && quote === '"') { current += ch + (text[i + 1] || ''); i += 1; continue; }
      if (ch === quote) quote = null;
      current += ch;
      continue;
    }
    if (ch === '\\') { current += ch + (text[i + 1] || ''); i += 1; continue; }
    if (ch === "'" || ch === '"') { quote = ch; current += ch; continue; }
    if (ch === ';' || ch === '|' || ch === '&' || ch === '\n') { parts.push(current); current = ''; continue; }
    current += ch;
  }
  if (quote) return null;
  parts.push(current);
  return parts.filter((part) => part.trim());
}

/**
 * True unless the command only mentions a chat endpoint: every part of it runs a program that prints, searches or
 * records text (git commit -m "...", grep, echo). Quote-aware, and any command or
 * process substitution, unknown program or unbalanced quote counts as running, so an unsure case stays checked.
 */
function chatEndpointInRunningSegment(command) {
  const text = String(command || '');
  // No notes-file shortcut here: its bash-style quote parser disagreed with PowerShell and cmd.exe twice (adversarial
  // rounds 9 and 10), and a heredoc runs line by line as a batch file. A notes write that names a chat endpoint is
  // refused once and passes with one `thumbgate satisfy`.
  if (hasForeignShellHazard(text)) return true;
  // Only a single line is judged, and anything whose quoting could differ from bash counts as running: a `#` that
  // starts a word (a comment's apostrophe would desync the quote tracking), ANSI-C or locale quotes, substitutions.
  if (/[\r\n]/.test(text)) return true;
  if (/(?:^|\s)#/.test(text) || /\$['"]/.test(text)) return true;
  if (/\$\(|`|<\(|>\(/.test(text)) return true;
  const parts = splitUnquoted(text);
  if (!parts) return true;
  return !parts.every((part) => {
    // A redirect can plant config or a script that a later git command runs (core.fsmonitor, a textconv, a hook).
    if (hasUnquotedRedirect(part)) return false;
    // Anything but plain words and quoted text (a function definition `echo () ( curl ... )`, a glob, an expansion).
    if (!isPlainShellText(part)) return false;
    const words = part.trim().split(/[ \t]+/);
    // Any VAR=value prefix can change what runs (GIT_PAGER, GIT_EXTERNAL_DIFF, LESSOPEN): never skip it.
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0] || '')) return false;
    // The program must be named bare (`./cat` or `/tmp/x/grep` could be anything), and `printf -v` assigns a variable.
    const program = String(words[0] || '');
    if (program === 'printf' && words.slice(1).some((word) => /^['"]?-/.test(word))) return false;
    if (program === 'git') {
      // Only `git commit` with no option before the subcommand and none that runs a command.
      if (!MENTION_ONLY_GIT_SUBCOMMANDS.has(words[1] || '')) return false;
      // Defence in depth: words[1] === 'commit' already rules out global options; quotes are dropped as bash does.
      return !words.slice(2).some((word) => GIT_RUNS_OPTION.test(word.replace(/['"]/g, '')));
    }
    return MENTION_ONLY_PROGRAMS.has(program);
  });
}

function trimTrailingNewlines(text) {
  let end = text.length;
  while (end > 0 && text[end - 1] === '\n') end -= 1;
  return text.slice(0, end);
}

// True only when every part of a command is `cd`, or echo/printf writing into a notes file. Such text mentions things;
// it does not do them. Anything unsure (pipe, substitution, comment, other program or file type) is false.
function isNotesOnlyWrite(command) {
  const text = String(command || '');
  // `cat >> notes.md <<'TAG'` with a quoted tag and nothing after the closing line: the body is only data.
  const heredoc = text.match(/^\s*cat\s+>>?\s*[\w./~-]+\.(?:md|txt|log|jsonl|csv)\s+<<(-?)\s*(['"])(\w+)\2[ \t]*\n([\s\S]*)$/i);
  if (heredoc) {
    // `<<-` strips leading tabs before looking for the closing line, so an indented tag ends the body too.
    const lines = trimTrailingNewlines(heredoc[4]).split('\n').map((line) => (heredoc[1] ? line.replace(/^\t+/, '') : line));
    return lines.indexOf(heredoc[3]) === lines.length - 1;
  }
  const segments = [[]];
  let word = '';
  let quote = null;
  const endWord = () => { if (word) segments[segments.length - 1].push(word); word = ''; };
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quote !== "'" && (c === '`' || (c === '$' && text[i + 1] === '('))) return false;
    if (quote) {
      if (c === quote) quote = null;
      else if (c === '\\' && quote === '"') { word += text[i + 1] || ''; i += 1; } else word += c;
    } else if (c === '$' && (text[i + 1] === "'" || text[i + 1] === '"')) return false;
    else if (c === "'" || c === '"') quote = c;
    else if (c === '\\') { word += text[i + 1] || ''; i += 1; }
    else if ('|<()'.includes(c) || (c === '#' && !word)) return false;
    else if (c === '>') { endWord(); segments[segments.length - 1].push('\u0000>'); if (text[i + 1] === '>') i += 1; }
    else if (c === '&') {
      if (text[i + 1] !== '&') return false;
      endWord(); segments.push([]); i += 1;
    } else if (c === ';' || c === '\n') { endWord(); segments.push([]); }
    else if (/\s/.test(c)) endWord();
    else word += c;
  }
  if (quote) return false;
  endWord();
  let writes = 0;
  const safe = segments.filter((words) => words.length).every((words) => {
    const at = words.indexOf('\u0000>');
    if (words[0] === 'cd') return at === -1 && words.length === 2;
    if ((words[0] !== 'echo' && words[0] !== 'printf') || String(words[1]).startsWith('-v')) return false;
    const target = words[at + 1] || '';
    writes += 1;
    return at !== -1 && words.length === at + 2 && /^[^$\u0000]+\.(?:md|txt|log|jsonl|csv)$/i.test(target);
  });
  return safe && writes > 0;
}

function safeJson(value) {
  try { return JSON.stringify(value); } catch { return ''; }
}

// Substitute plain shell assignments made in the same command (`X=…`, `export X=…`) into later $X / ${X}.
// Command substitutions and anything else that needs a shell are left as they are.
const SHELL_ASSIGN_RE = /(?:^|[;&|\n(][^\S\n]*|\bexport\s+)([A-Za-z_][A-Za-z0-9_]*)=(?:"([^"$`]*)"|'([^']*)'|([^\s;&|$`'"()]+))/g;
function expandShellVariables(command) {
  const text = String(command || '');
  if (!text.includes('$') || !text.includes('=')) return '';
  const vars = new Map();
  for (const m of text.matchAll(SHELL_ASSIGN_RE)) vars.set(m[1], m[2] ?? m[3] ?? m[4] ?? '');
  if (vars.size === 0) return '';
  const expanded = text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (all, a, b) => {
    const key = a || b;
    return vars.has(key) ? vars.get(key) : all;
  });
  return expanded === text ? '' : expanded;
}

function buildMatchSurfaces(toolName, toolInput = {}, options = {}) {
  const name = String(toolName || '').trim();
  const command = String(toolInput.command || '').trim();
  const filePath = String(toolInput.file_path || toolInput.path || '').trim();
  const surfaces = [];
  const push = (s) => {
    const v = String(s || '').trim();
    if (v && !surfaces.includes(v)) surfaces.push(v);
  };
  push(command);
  // `URL=https://…/messages; curl -X POST "$URL"` hides the target in a variable; gates also see it expanded.
  push(expandShellVariables(command));
  // `echo <base64> | base64 -d | sh` hides the real command; every gate also sees the decoded text.
  for (const decoded of decodeShellPayloads(command)) {
    push(decoded);
    for (const inner of unwrapCommandPayloads(decoded)) push(inner);
  }
  // `sh -c '…'`, `eval '…'` and `python -c "os.system('…')"` run a command inside a string; gates see that command too.
  for (const inner of unwrapCommandPayloads(command)) push(inner);
  push(filePath);
  // A patch edits several files at once; a path rule must see each one, not just the first.
  if (EDIT_LIKE_TOOLS.has(name) && Array.isArray(toolInput.file_paths)) toolInput.file_paths.forEach(push);
  push(name);
  // A Codex patch: content rules read its text, as they did when it was the call's command.
  const patchText = String(toolInput.patch_text || '');
  push(patchText);
  if (patchText) push(`apply_patch ${patchText}`);
  if (name && command) push(`${name} ${command}`);
  if (name && filePath) push(`${name} ${filePath}`);
  for (const key of ['url', 'endpoint', 'method', 'action', 'path']) {
    if (toolInput[key] == null) continue;
    const v = String(toolInput[key]).slice(0, 400);
    push(v);
    if (name) push(`${name} ${v}`);
  }
  // An HTTP tool's request body is what actually goes out (a Teams or Slack message). Only gates that judge an
  // outgoing request read it: a body that merely mentions `send_message` must not look like an email send.
  if (options.includeRequestBody) {
    const target = toolInput.url || toolInput.endpoint || '';
    for (const key of ['body', 'data', 'json', 'payload']) {
      if (toolInput[key] == null) continue;
      const raw = typeof toolInput[key] === 'string' ? toolInput[key] : safeJson(toolInput[key]);
      const v = String(raw).slice(0, 4000);
      push(`${name} ${[toolInput.method, target].filter(Boolean).join(' ')} ${v}`.trim());
    }
    // Who the request goes out as is in its headers (a Slack user token): the as-user gate reads them with the target.
    if (toolInput.headers != null) {
      const headers = typeof toolInput.headers === 'string' ? toolInput.headers : safeJson(toolInput.headers);
      push(`${name} ${[toolInput.method, target].filter(Boolean).join(' ')} ${String(headers).slice(0, 2000)}`.trim());
    }
  }
  if (/(?:browseros[-_]neo|browser_(?:type|fill|navigate|click)|zernio|linkedin|bluesky|threads|reddit)/i.test(name)) {
    for (const key of ['code', 'text', 'value', 'post', 'caption']) {
      if (toolInput[key] == null) continue;
      const v = String(toolInput[key]).slice(0, 4000);
      push(v);
      if (name) push(`${name} ${v}`);
    }
  }
  return surfaces;
}

const REQUEST_BODY_GATE_IDS = new Set(['outbound-chat-send', 'outbound-message-as-user']);

const NON_EMAIL_SEND_TOOLS = new Set(['mcp__claude-code-remote__send_message']);

// A short acknowledgement sent as the person ("Thanks, will do", "On it") makes no claim that needs proof, so it does
// not need an evidence file (field report, 7 Dec 2026: Teams replies were refused). Only a closed list of phrases
// passes (see docs/designs/2026-12-07-claim-free-chat-replies.md); anything else still needs it.
const OUTBOUND_BODY_KEYS = ['text', 'content', 'message', 'body', 'markdown', 'html'];
// An acknowledgement is one of a few fixed phrases, matched on the raw text (no normalisation, so a styled or fullwidth
// letter, a hidden character or any other lookalike simply fails to match). No free words, no names, no digits: a short
// closed set cannot carry a claim, an approval ("yes", "sounds good") or hidden data. "will do" is the one commitment kept.
const ACK_LEAD = '(?:thanks|thank you)(?: so much)?';
const ACK_CORE = "(?:will do|on it|noted|got it|i(?:'ll| will) take a look)";
const ACK_PHRASE_RE = new RegExp(`^(?:${ACK_LEAD}(?:, ${ACK_CORE})?|${ACK_CORE})[.!]?$`);
const MAX_ACK_CHARS = 60;

// Up to four spellings of a phrase pass: all lowercase, first letter capitalised, and either of those with the
// pronoun written "I". Any other casing would be a free bit per letter, so it fails.
function isAcknowledgementText(text) {
  const raw = String(text || '');
  if (!raw || raw.length > MAX_ACK_CHARS) return false;
  const lower = raw.toLowerCase();
  const capitalised = lower[0].toUpperCase() + lower.slice(1);
  const withI = (value) => value.replace(/(^|\s)i(?=['\s])/g, '$1I');
  const spellings = new Set([lower, capitalised, withI(lower), withI(capitalised)]);
  return spellings.has(raw) && ACK_PHRASE_RE.test(lower);
}

// Routing fields are not message text. Only these exact key names are accepted, each with a value in a known id format
// (a Teams chat or thread id, a Slack channel or message timestamp, a Graph message id, a UUID). No `to`, `user`, `team`
// or suffix patterns: those can address an email recipient or smuggle a label. The values are still caller-chosen ids,
// so an id field can carry a few dozen characters; that is accepted below.
const ROUTING_KEYS = new Set(['chat_id', 'chatId', 'channel', 'channel_id', 'channelId', 'thread_id', 'threadId',
  'message_id', 'messageId', 'reply_to_id', 'replyToId', 'conversation_id', 'conversationId']);
const ROUTING_ID_RES = [
  /^19:[A-Za-z0-9_-]{4,60}@thread\.[A-Za-z0-9]{2,12}$/, // Teams chat or channel thread id
  /^[CDGUW][A-Z0-9]{8,12}$/, // Slack channel, DM, group or user id
  /^\d{10}\.\d{6}$/, // Slack message timestamp
  /^\d{10,19}$/, // Graph / Teams numeric message id
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, // UUID
];

// Only a chat-send tool is exempt: a Slack or Teams MCP server with a plain "send/post/reply ... message" tool (or a
// Microsoft 365 / Graph server's "send_chat_message"). Mail, file, upload, broadcast and any other tool name is not.
const CHAT_TOOL_TAIL = '(?:send|post|reply)(?:_to)?_(?:(?:chat|channel|thread)_)?(?:message|reply)';
const CHAT_SEND_TOOL_RE = new RegExp(`^mcp__(?:[a-z0-9]+[-_])*(?:slack|teams)(?:[-_][a-z0-9]+)*__${CHAT_TOOL_TAIL}$|^mcp__(?:[a-z0-9]+[-_])*(?:ms365|msgraph|microsoft[-_]?365)(?:[-_][a-z0-9]+)*__(?:send|post)_chat_message$`, 'i');

// The call must be flat: top-level keys only, each either an allowlisted routing key with an id-format value or the one
// message body (a string, or an object holding just one body string, as Graph does with body.content). Any other key,
// string, number, boolean, array or deeper object means the shape is unknown and the gate applies. Exactly one body
// string may exist.
function isClaimFreeAcknowledgement(toolInput = {}, toolName = '') {
  if (!CHAT_SEND_TOOL_RE.test(String(toolName || ''))) return false;
  if (!toolInput || typeof toolInput !== 'object' || Array.isArray(toolInput)) return false;
  const bodies = [];
  let routing = 0;
  for (const [key, value] of Object.entries(toolInput)) {
    if (typeof value === 'string' && ROUTING_KEYS.has(key)) {
      // At most two id fields (a chat or channel plus a thread or message), so ids cannot carry bulk data.
      if ((routing += 1) > 2 || !ROUTING_ID_RES.some((re) => re.test(value))) return false;
    } else if (typeof value === 'string' && OUTBOUND_BODY_KEYS.includes(key)) {
      bodies.push(value);
    } else if (value && typeof value === 'object' && !Array.isArray(value) && OUTBOUND_BODY_KEYS.includes(key)) {
      const inner = Object.entries(value);
      if (inner.length !== 1 || !OUTBOUND_BODY_KEYS.includes(inner[0][0]) || typeof inner[0][1] !== 'string') return false;
      bodies.push(inner[0][1]);
    } else {
      return false;
    }
  }
  return bodies.length === 1 && isAcknowledgementText(bodies[0]);
}

// curl/wget that only reads: no body, upload, form, non-GET method, config file, proxy tricks or credentials in
// the URL, and nothing fed in from a file or a substitution. Output may be piped to a reader (grep/head/jq/…).
const HTTP_READER_STAGE_RE = /^(?:grep|rg|head|tail|jq|wc|cut|sort|uniq|tr|cat|less|python3?\s+-m\s+json\.tool)\b/;
// Flags a status check may use. Anything else (uploads, data, headers, proxies, attached args like -T/etc/x) is not exempt.
const CURL_SAFE_SHORT_RE = /^-[sSfLIikv]+$/;
const CURL_SAFE_LONG = new Set(['--silent', '--show-error', '--fail', '--location', '--head', '--include', '--insecure', '--verbose', '--compressed', '--spider', '-q', '-O-', '-qO-', '--quiet']);
const CURL_SAFE_WITH_VALUE = new Set(['-m', '--max-time', '--connect-timeout', '--retry', '-w', '--write-out', '-o', '--output', '-O', '--timeout', '--tries']);

function isServicePrefixedHealthUrl(u) {
  const m = /^https?:\/\/[^/]+((?:\/[\w.-]+){1,4})\/?$/.exec(u);
  if (!m) return false;
  const segs = m[1].split('/').filter(Boolean).map((x) => x.replace(/\.json$/, ''));
  const last = segs[segs.length - 1];
  const prev = segs[segs.length - 2];
  const tail = /^(?:ready|live|liveness|readiness)$/.test(last) && /^(?:health|healthz|healthcheck|_health)$/.test(prev);
  const healthLast = /^(?:health|healthz|healthcheck|_health|readyz|livez)$/.test(last);
  if (!tail && !healthLast) return false;
  const prefix = segs.slice(0, tail ? -2 : -1);
  return prefix.length <= 3 && prefix.every((x) => /^(?:[a-z][a-z-]{1,19}|v\d{1,2})$/.test(x));
}

function isPlainHttpRead(command) {
  const text = String(command || '').trim();
  if (!text || /\$|`|<|\n|;|&|\|\|/.test(text)) return false; // `&` also runs a second command in the background // a variable could carry a secret into the URL
  const stages = text.split('|').map((stage) => stage.trim());
  const [first, ...rest] = stages;
  if (!/^(?:curl|wget)\s/.test(first) || !rest.every((stage) => HTTP_READER_STAGE_RE.test(stage))) return false;
  const tokens = first.match(/"[^"]*"|'[^']*'|\S+/g).slice(1);
  const urls = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i].replace(/^(["'])(.*)\1$/, '$2');
    if (/^https?:\/\//.test(tok)) { urls.push(tok); continue; }
    if (CURL_SAFE_SHORT_RE.test(tok) || CURL_SAFE_LONG.has(tok) || /^--(?:max-time|connect-timeout|retry|timeout|tries)=\d+$/.test(tok)) continue;
    // A header that only names a format or a client carries no data out (Authorization, Cookie and the rest stay flagged).
    if (/^(?:-H|--header)$/.test(tok)) {
      const value = (tokens[i + 1] || '').replace(/^(["'])(.*)\1$/, '$2');
      if (!/^(?:Accept:\s*(?:application\/json|text\/plain|text\/html|application\/xml|\*\/\*)|User-Agent:\s*(?:curl|Wget|Mozilla)\/[\d.]{1,12})$/i.test(value)) return false;
      i += 1;
      continue;
    }
    if (CURL_SAFE_WITH_VALUE.has(tok)) {
      const value = (tokens[i + 1] || '').replace(/^(["'])(.*)\1$/, '$2');
      i += 1;
      if (/^(?:-o|--output|-O)$/.test(tok) && !/^(?:\/dev\/null|-)$/.test(value)) return false; // writes a file, or names one
      if (/^(?:-w|--write-out)$/.test(tok) ? /@/.test(value) : !/^\d+$/.test(value) && !/^(?:\/dev\/null|-)$/.test(value)) return false;
      continue;
    }
    return false;
  }
  if (urls.length === 0 || urls.some((u) => /[?#@]/.test(u))) return false;
  // Only a status check counts: a HEAD request, an http_code probe, or a health-style path with no query string.
  // Any other GET can still carry data out in its URL, so it keeps warning.
  const headFlag = first.split(/\s+/).some((w) => (/^-[a-zA-Z]+$/.test(w) && w.includes('I')) || w === '--head' || w === '--spider');
  if (headFlag || /%\{(?:http_code|response_code)\}/.test(first)) return true;
  return urls.every((u) => /^https?:\/\/[^/]+(?:\/(?:api\/)?(?:v\d+\/)?(?:health|healthz|healthcheck|status|version|ready|readyz|livez|ping|_health)(?:\.json)?)?\/?$/.test(u)
    // A health endpoint under a service prefix (`/actuator/health`, `/internal/api/health`, `/health/ready`) is the same read.
    // Each prefix segment must be a short plain word (or `v1`): a long or random segment could carry a secret out in the URL.
    || isServicePrefixedHealthUrl(u));
}

const PROTECTED_BRANCH_NAMES = new Set(['main', 'master', 'develop']);
// True when a `git push` in the command lands on main, master or develop: an explicit refspec (`origin main`,
// `HEAD:main`, `+main`, `refs/heads/main`) or a bare push from a checkout on one of those branches.
function isProtectedBranchPush(command, cwd) {
  for (const part of String(command || '').split(/&&|\|\||;|\n/)) {
    const m = /^(?:[^=\s]+=\S*\s+)*git\s+(?:-C\s+(\S+)\s+)?push\b(.*)$/.exec(part.trim());
    if (!m) continue;
    const words = m[2].trim().split(/\s+/).filter(Boolean);
    if (words.some((w) => w === '--delete' || w === '-d' || w === '--dry-run' || w === '-n')) continue;
    const positional = words.filter((w) => !w.startsWith('-'));
    const refspecs = positional.slice(1);
    // `--tags` alone pushes only tags, but `git push origin main --tags` still updates main.
    if (refspecs.length === 0 && words.includes('--tags')) continue;
    if (refspecs.length > 0) {
      if (refspecs.some((r) => {
        const dest = r.replace(/^\+/, '').split(':').pop().replace(/^refs\/heads\//, '');
        return PROTECTED_BRANCH_NAMES.has(dest);
      })) return true;
      continue;
    }
    const base = cwd || process.cwd();
    const dir = m[1] ? path.resolve(base, m[1]) : base;
    const branch = safeExecFileLines('git', ['symbolic-ref', '--short', '-q', 'HEAD'], dir)[0];
    if (branch && PROTECTED_BRANCH_NAMES.has(branch.trim())) return true;
  }
  return false;
}

const SAFE_FORCE_LEASE_WRAPPERS = new Set(['command', 'exec', 'time', 'nohup']);
const SAFE_FORCE_LEASE_GIT_BINS = new Set(['git', '/usr/bin/git', '/usr/local/bin/git', '/opt/homebrew/bin/git']);
const UNQUOTED_SHELL_META = new Set([';', '&', '|', '<', '>', '(', ')', '{', '}', '*', '?', '[', ']', '#', '~']);

function tokenizeSingleSimpleCommand(command) {
  if (typeof command !== 'string' || !command || /[^\x20-\x7e\t]/.test(command) || /[$`!\\]/.test(command)) return null;
  const tokens = [];
  let cur = '', inToken = false, quote = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote !== null) { if (ch === quote) quote = null; else cur += ch; continue; }
    if (ch === ' ' || ch === '\t') { if (inToken) { tokens.push(cur); cur = ''; inToken = false; } continue; }
    if (ch === "'" || ch === '"') { quote = ch; inToken = true; continue; }
    if (UNQUOTED_SHELL_META.has(ch)) return null;
    cur += ch; inToken = true;
  }
  if (quote !== null) return null;
  if (inToken) tokens.push(cur);
  return tokens.length > 0 ? tokens : null;
}

function isSafeFeatureForceWithLeasePush(command) {
  const argv = tokenizeSingleSimpleCommand(command);
  if (!argv || argv.length < 4) return false;
  let idx = 0;
  while (idx < argv.length && SAFE_FORCE_LEASE_WRAPPERS.has(argv[idx])) idx += 1;
  if (idx >= argv.length || !SAFE_FORCE_LEASE_GIT_BINS.has(argv[idx])) return false;
  idx += 1;
  const globals = [];
  while (idx < argv.length && argv[idx].startsWith('-')) {
    const flag = argv[idx]; globals.push(flag); idx += 1;
    if (flag === '-C') { if (idx >= argv.length) return false; globals.push(argv[idx]); idx += 1; }
  }
  if (idx >= argv.length || argv[idx] !== 'push') return false;
  const { hasUnsafeGitPushGlobalOptions, parseGitPushArgs } = require('./security-baseline');
  if (hasUnsafeGitPushGlobalOptions(globals)) return false;
  const p = parseGitPushArgs(argv.slice(idx + 1));
  return Boolean(p.hasLease && !p.hasInvalidRemote && !p.hasPlainForce && !p.hasNoLease && !p.hasExecProgram && !p.hasBulkRef && !p.hasDelete && !p.hasPrune && !p.hasDynamic && !p.ambiguous && !p.hasPlusRef && !p.hasColonDelete && !p.hasMalformedRef && !p.hasProtectedDest && p.refspecs.length >= 1);
}

function matchGate(gate, toolName, toolInput = {}, options = {}) {
  const exec = gateExecution(toolInput, options);
  if (!gateAppliesToProject(gate, exec.projectKey, exec)) return { matched: false };
  // A bare `git push` names no branch; it pushes the current one, so look it up in the call's folder first.
  // On the canonical retry pass (`originalCommand` verified against `command`), keep git `-C <dir>` flags that canonicalizeGitCommand stripped.
  const rawPushCmd = toolInput.originalCommand;
  const rawPushBase = rawPushCmd && (/git\s+push/.test(rawPushCmd) ? textWithoutInertForcePushMentions(rawPushCmd) : rawPushCmd);
  const pushCmd = rawPushCmd && canonicalizeCommandForGates(rawPushBase) === toolInput.command
    ? canonicalizeCommandPositions(rawPushBase)
    : toolInput.command;
  if (gate.id === 'protected-branch-push' && !isProtectedBranchPush(pushCmd, resolveToolCallCwd(toolInput, options) || undefined)) {
    return { matched: false };
  }
  // Allow single-command --force-with-lease on an explicit non-protected branch; keep protected/ambiguous targets denied.
  if (gate.id === 'force-push' && !gate.source && toolName === 'Bash') {
    const raw = toolInput.originalCommand;
    const safe = raw && canonicalizeCommandForGates(raw) === toolInput.command
      ? isSafeFeatureForceWithLeasePush(raw)
      : (isSafeFeatureForceWithLeasePush(toolInput.command)
        && (!raw || isSafeFeatureForceWithLeasePush(raw)));
    if (safe) return { matched: false };
  }
  if (gate.id === 'outbound-email-send') {
    // An agent reporting back to its own Claude project is not email. Exact name only.
    if (NON_EMAIL_SEND_TOOLS.has(String(toolName || ''))) return { matched: false };
    // A later pass judges a flattened command and keeps the real one in originalCommand; trust it only if they agree.
    const raw = toolInput.originalCommand;
    const written = raw && canonicalizeCommandForGates(raw) === toolInput.command ? raw : toolInput.command;
    // Only a shell call writes notes; any other tool could carry a `command` field its server ignores (round 11, m1).
    if (toolName === 'Bash' && isNotesOnlyWrite(written)) return { matched: false };
  }
  // A command that only mentions a chat endpoint (grep, a commit message) sends nothing.
  // Shell calls only: an MCP or HTTP tool can carry an extra `command` field its server ignores (round 11, B1).
  if (gate.id === 'outbound-message-as-user' && toolName === 'Bash' && toolInput.command
    // Both the command and any originalCommand must be mention-only: a caller-supplied originalCommand can only make
    // the check stricter, never stand in for the command (round 12: canonicalisation does not keep shell meaning).
    && !chatEndpointInRunningSegment(toolInput.command)
    && !(toolInput.originalCommand && chatEndpointInRunningSegment(toolInput.originalCommand))) {
    return { matched: false };
  }
  // A claim-free acknowledgement through a chat tool (not a shell call) needs no evidence file.
  if (gate.id === 'outbound-message-as-user' && toolName !== 'Bash' && process.env.THUMBGATE_ACK_EXEMPT !== '0' && isClaimFreeAcknowledgement(toolInput, toolName)) {
    try {
      // Exempt sends go to their own file (exempt.log beside the block log) so a flood of them cannot roll the block history over.
      const blockLog = require('./block-log');
      const env = { ...process.env, THUMBGATE_BLOCK_LOG: process.env.THUMBGATE_BLOCK_LOG === '0' ? '0' : blockLog.blockLogPath(process.env).replace(/[^/\\]*$/, 'exempt.log') };
      // The accepted body is the one string under a body key, at the top level or one object down.
      const bodyOf = (value) => (typeof value === 'string' ? value : (value && typeof value === 'object' ? Object.values(value).find((v) => typeof v === 'string') : '')) || '';
      const accepted = OUTBOUND_BODY_KEYS.map((k) => bodyOf(toolInput[k])).find(Boolean) || '';
      blockLog.appendBlockLine({ decision: 'exempt', gate: gate.id, tool: toolName, what: accepted, reason: 'acknowledgement only; no evidence file needed' }, { env });
    } catch { /* logging never changes the decision */ }
    return { matched: false };
  }
  // A plain curl/wget GET (a status or health check) sends nothing, so it is not egress (2026-11-30: 299 warnings).
  if (gate.id === 'deny-network-egress') {
    // The retry pass judges a canonical form (pipes become `;`); judge the original it came from, if they agree.
    const raw = toolInput.originalCommand;
    const probe = raw && canonicalizeCommandForGates(raw) === toolInput.command ? raw : toolInput.command;
    if (isPlainHttpRead(probe)) return { matched: false };
  }
  // Primary text for audit/reasoning: prefer command, then tool name (MCP).
  const matchSurfaces = buildMatchSurfaces(toolName, toolInput, { includeRequestBody: REQUEST_BODY_GATE_IDS.has(gate.id) });
  let matchText = matchSurfaces[0] || String(toolName || '');

  // Claw/hybrid support: enrich matchText with claw metadata (for EnterpriseClaw/OpenShell/Perplexity hybrid agents)
  const clawCtx = toolInput.clawContext || toolInput._claw || (toolInput.agentId ? {
    actionType: toolInput.actionType || 'unknown',
    agentId: toolInput.agentId || 'unknown',
    hybridRoute: toolInput.hybridRoute || 'unknown',
    screenInteraction: !!toolInput.screenInteraction,
    fileAccess: !!toolInput.fileAccess,
  } : null);

  if (clawCtx) {
    const actionType = clawCtx.actionType || clawCtx.claw_action_type || 'unknown';
    const parts = [
      matchText,
      `claw_style: true`,
      `agent_identity: ${clawCtx.agentId || 'unknown'}`,
      `claw_action_type: ${actionType}`,
      `hybrid_route: ${clawCtx.hybridRoute || 'unknown'}`,
    ];

    if (clawCtx.screenInteraction || actionType.includes('screen')) {
      parts.push('screen_interaction');
      parts.push('interact screen');
    }
    if (clawCtx.fileAccess || actionType.includes('file') || actionType.includes('fs')) {
      parts.push('file_system_access');
      parts.push('local device file system access');
    }
    if (actionType === 'dynamic-tool-creation' || actionType.includes('create-tool') || actionType.includes('define-tool')) {
      parts.push('create tool');
    }

    matchText = parts.filter(Boolean).join(' | ');
    if (!matchSurfaces.includes(matchText)) matchSurfaces.push(matchText);
  }

  const affected = options.affected || extractAffectedFiles(toolName, toolInput, options);
  const affectedFiles = affected.files;
  const repoRoot = affected.repoRoot;
  const governanceState = options.governanceState || loadGovernanceState();
  const constraints = options.constraints || loadConstraints();

  if (isSelfProtectGate(gate.id) && toolName !== 'Bash' && !touchesUnunlockableApprovalStore(affectedFiles, toolInput) && hasActiveProtectedApproval(governanceState, affectedFiles, { floor: true })) {
    return { matched: false, matchText, affectedFiles };
  }

  if (gate.id === 'self-protect-config' || gate.id === 'self-protect-hooks-disable') {
    const floorMatch = matchSelfProtectHardFloor(gate, toolName, toolInput, { ...options, affected });
    if (!floorMatch) {
      return { matched: false, matchText, affectedFiles };
    }
    return {
      matched: true,
      matchText: floorMatch.matchText || matchText,
      affectedFiles: floorMatch.affectedFiles || affectedFiles,
      taskScopeViolation: null,
      branchGovernanceViolation: null,
    };
  }

  if (gate.id === 'on-demand-freeze-mode' || (gate.when && gate.when.constraints && gate.when.constraints.freeze_mode)) {
    let freezePaths = [];
    if (process.env.THUMBGATE_FREEZE_PATHS) {
      freezePaths = process.env.THUMBGATE_FREEZE_PATHS.split(',').map(p => p.trim()).filter(Boolean);
    } else if (constraints.freeze_mode && typeof constraints.freeze_mode.value === 'string') {
      freezePaths = constraints.freeze_mode.value.split(',').map(p => p.trim()).filter(Boolean);
    } else if (constraints.freeze_mode && Array.isArray(constraints.freeze_mode.value)) {
      freezePaths = constraints.freeze_mode.value;
    } else if (governanceState.taskScope && Array.isArray(governanceState.taskScope.allowedPaths)) {
      freezePaths = governanceState.taskScope.allowedPaths;
    }

    if (freezePaths.length > 0) {
      const outsideFiles = affectedFiles.filter((filePath) => !matchesAnyGlob(filePath, freezePaths));
      if (outsideFiles.length > 0) {
        return { matched: true, matchText, affectedFiles };
      } else {
        return { matched: false, matchText, affectedFiles };
      }
    }
  }

  if (Array.isArray(gate.toolNames) && gate.toolNames.length > 0 && !gate.toolNames.includes(toolName)
    && !(toolInput.patch_text && gate.toolNames.includes('apply_patch'))) {
    return { matched: false, matchText, affectedFiles };
  }

  if (gate.id === 'outbound-off-brand-vertical-block') {
    // A page read or a form lookup on the operator's own site (gate.ownHosts) is not a post.
    if (isOwnSiteLookup(toolName, toolInput, gate.ownHosts)) {
      return { matched: false, matchText, affectedFiles };
    }
    if (EDIT_LIKE_TOOLS.has(toolName) || toolName === 'Read' || toolName === 'Glob' || toolName === 'Grep' || toolName === 'LS') {
      return { matched: false, matchText, affectedFiles };
    }
    if (toolName === 'Bash') {
      const trimmedCmd = String(toolInput.command || '').trimStart();
      if (/^(?:git|rg|grep|ls|cat|head|tail|wc|find)\b/.test(trimmedCmd) || /^node\s+--test\b/.test(trimmedCmd) || /^npm\s+(?:test|run\s+test)\b/.test(trimmedCmd)) {
        return { matched: false, matchText, affectedFiles };
      }
    }
  }

  let intentOnly = false;
  if (gate.pattern) {
    try {
      if (gate.id === 'permission-change-approval') {
        if (isRemedyToolName(toolName) || !isCommandPositionPermissionChange(toolName, toolInput)) {
          return { matched: false, matchText, affectedFiles };
        }
        if (isSafeLocalCredentialHardeningCommand(toolName, toolInput)) {
          return { matched: false, matchText, affectedFiles };
        }
        if (isRoutineRepoChmod(toolName, toolInput)) {
          return { matched: false, matchText, affectedFiles };
        }
      } else if (gate.id === 'gh-api-pr-create-restricted') {
        if (!isGhApiPrCreateCommand(String(toolInput.command || ''))) {
          return { matched: false, matchText, affectedFiles };
        }
      } else if (isInertGitPushText(gate, toolName, toolInput)) {
        return { matched: false, matchText, affectedFiles };
      } else if (isInertEchoOfLearnedCommand(gate, toolName, toolInput)) {
        return { matched: false, matchText, affectedFiles };
      } else {
        const regex = compileGatePattern(gate, toolName);
        // Match command text, tool name, and light payload surfaces. MCP tools
        // (e.g. Gmail send_message) have no `command` field — without multi-surface
        // matching, every pattern gate against them is permanently inert.
        const surfaces = matchSurfaces.length > 0 ? matchSurfaces : [matchText];
        // A learned delete command also matches the same delete written as a Python call (scripts/delete-equivalence.js).
        const anySurfaceMatch = surfaces.some((surface) => patternMatchesCommand(regex, surface))
          || require('./delete-equivalence').isReworkedLearnedDelete(gate, toolName, toolInput);
        // The same action spelled another way, recorded on the gate by scripts/rule-mutation.js when it was learned.
        if (!anySurfaceMatch && gate.intent && require('./rule-mutation').intentMatches(gate, toolName, toolInput)) {
          intentOnly = true;
        } else if (!anySurfaceMatch) {
          return { matched: false, matchText, affectedFiles };
        }
      }
      if (isBreakGlassSettingsBypass(gate, affectedFiles, options)) {
        return { matched: false, matchText, affectedFiles };
      }
    } catch {
      return { matched: false, matchText, affectedFiles };
    }
  }

  if (gate.executable_hash && toolInput.command) {
    // The gate's own `when` clause is checked first: the caller drops the gate when it is false, and hashing the binary
    // (123 MB for node) before that cost every `node ...` call a full read (field report, 8 Dec 2026). The verdict is
    // the same, since both conditions have to hold for the gate to apply.
    if (gate.when && options.constraints && !checkWhenClause(gate.when, options.constraints)) return { matched: false, matchText, affectedFiles };
    const actualHash = computeExecutableHash(toolInput.command);
    if (actualHash !== gate.executable_hash) return { matched: false, matchText, affectedFiles };
  }

  if (Array.isArray(gate.fileGlobs) && gate.fileGlobs.length > 0) {
    const scopedFiles = affectedFiles.filter((filePath) => matchesAnyGlob(filePath, gate.fileGlobs));
    if (scopedFiles.length === 0) return { matched: false, matchText, affectedFiles };
  }

  let taskScopeViolation = null;
  if (gate.requireTaskScope) {
    if (isBreakGlassSettingsBypass(gate, affectedFiles, options)) {
      return { matched: false, matchText, affectedFiles };
    }
    if (!shouldEnforceTaskScope(gate, governanceState, toolName, toolInput, affectedFiles)) {
      return { matched: false, matchText, affectedFiles };
    }
    taskScopeViolation = buildTaskScopeViolation(governanceState.taskScope, affectedFiles);
    if (!taskScopeViolation) return { matched: false, matchText, affectedFiles };
    if (shouldQuietMissingTaskScope(taskScopeViolation, toolName, toolInput, repoRoot, options)) {
      return { matched: false, matchText, affectedFiles };
    }
  }

  let protectedApprovalViolation = null;
  if (gate.requireProtectedApproval) {
    if (isBreakGlassSettingsBypass(gate, affectedFiles, options)) {
      return { matched: false, matchText, affectedFiles };
    }
    const protectedGlobs = sanitizeGlobList(
      Array.isArray(gate.protectedGlobs) && gate.protectedGlobs.length > 0
        ? gate.protectedGlobs
        : (governanceState.taskScope && governanceState.taskScope.protectedPaths) || DEFAULT_PROTECTED_FILE_GLOBS
    );
    protectedApprovalViolation = buildProtectedApprovalViolation(
      protectedGlobs,
      governanceState.protectedApprovals,
      affectedFiles,
    );
    if (!protectedApprovalViolation) return { matched: false, matchText, affectedFiles };
  }

  let branchGovernanceViolation = null;
  if (gate.requireBranchGovernance || gate.requireReleaseReadiness) {
    branchGovernanceViolation = buildBranchGovernanceViolation(
      governanceState,
      toolInput,
      affectedFiles,
      repoRoot,
      gate.requireReleaseReadiness === true,
    );
    if (!branchGovernanceViolation) return { matched: false, matchText, affectedFiles };
  }

  return {
    matched: true,
    matchText,
    affectedFiles,
    taskScopeViolation,
    branchGovernanceViolation,
    ...(intentOnly ? { intentOnly: true } : {}),
  };
}

// Law 12: a match through a gate's recorded intent (not its learned text) warns until THUMBGATE_INTENT_GATES=enforce.
function gateForIntentMatch(gate, matchDetails) {
  if (!matchDetails || !matchDetails.intentOnly || gate.action !== 'block') return gate;
  if (require('./rule-mutation').intentEnforced()) return gate;
  // The person turned on refusing thumbed-down commands: the same command written another way (command family) and the
  // same path deleted another way (delete-path) are refused too. A force-push intent stays a warning here: the exact
  // push is already a default hard block.
  const mode = thumbsDownBlockMode();
  const strongIntentAllowed = mode === 'strong' && Number(gate.humanStrength) === 2;
  if (gate.hardDeny === true && (mode === 'all' || strongIntentAllowed) && gate.intent && (gate.intent.kind === 'command-family' || gate.intent.kind === 'delete-path')) return gate;
  // Strict mode (#6342): a person's own thumbs-down rule is refused in every spelling it recorded (flag order, quoting,
  // joined flags, ./ and $PWD paths, cd-then-run), not only the literal text.
  if (gate.hardDeny === true && (process.env.THUMBGATE_STRICT_ENFORCEMENT === '1' || String(process.env.THUMBGATE_GOVERNANCE_MODE || '').trim().toLowerCase() === 'live')) return gate;
  const { hardDeny, humanStrength, ...rest } = gate;
  return {
    ...rest,
    action: 'warn',
    severity: 'medium',
    message: `${gate.message || gate.id} (same action written another way; warning only until ${require('./rule-mutation').INTENT_ENV}=enforce)`,
  };
}

function hardDenyFields(gate) {
  return gate.hardDeny === true ? { hardDeny: true, ...(!gate.condition && Number(gate.humanStrength) === 2 ? { humanStrength: 2 } : {}) } : {};
}

function approveStaysBlocking(gateId, autonomous) {
  const mode = resolveGovernanceMode();
  if (mode === 'live' || process.env.THUMBGATE_STRICT_ENFORCEMENT === '1') return !overriddenByOwner(gateId);
  return !autonomous && (mode === 'simulation' || mode === 'batch');
}

function emitDeferredWarn(deferred, execution, toolName, toolInput) {
  recordStat(deferred.gate.id, 'warn', deferred.gate, { ...execution, toolName, toolInput });
  const auditRecord = recordAuditEvent({ ...execution, toolName, toolInput, decision: 'warn', gateId: deferred.gate.id, message: deferred.message, severity: deferred.gate.severity, source: 'gates-engine' });
  auditToFeedback(auditRecord, execution);
  return { decision: 'warn', gate: deferred.gate.id, message: deferred.message, severity: deferred.gate.severity, reasoning: deferred.reasoning };
}

// Tells a page read or a form lookup on the operator's own site apart from outbound posting, for a rule that names
// browser tools. Anything it cannot read in full is not a lookup.
const SOCIAL_HOST = /linkedin\.com|ugcPosts|bsky\.app|com\.atproto|threads\.(?:com|net)|\b(?:x|twitter)\.com|reddit\.com|substack\.com|medium\.com|dev\.to/i;
// Browser tools that cannot write into a page.
const READ_TOOL = /^mcp__browseros[-_]neo__(?:navigate|tabs|read|grep|snapshot|screenshot|diff|wait)$/;
const RUN_TOOL = /^mcp__browseros[-_]neo__run$/;

const LITERAL = String.raw`(?:'[^'\\\n]*'|"[^"\\\n]*"|\d+|\{[\w\s:,]*(?:(?:'[^'\\\n]*'|"[^"\\\n]*")[\w\s:,]*)*\})`;
const ARGS = String.raw`\(\s*((?:${LITERAL}(?:\s*,\s*${LITERAL})*)?)\s*\)`;
const OPEN = new RegExp(String.raw`^\s*(?:const|let)\s+(\w+)\s*=\s*await\s+browser\.open${ARGS}\s*;?`);
const STEP = new RegExp(String.raw`^\s*(?:(?:const|let)\s+\w+\s*=\s*|return\s+)?await\s+(\w+)\.(goto|snapshot|read|grep|click|fill|type|press|selectOption|check|waitForSelector|waitForText)${ARGS}\s*;?`);
const RETURN = /^\s*return\s+\w+(?:\.\w+)?\s*;?/;

function isOwnUrl(argument, ownHosts) {
  const text = /^\s*(['"])(.*?)\1/.exec(argument);
  if (!text) return false;
  try {
    const url = new URL(text[2]);
    return url.protocol === 'https:' && !url.username && ownHosts.includes(url.hostname);
  } catch {
    return false;
  }
}

/** A script made only of literal steps on tabs it opened itself on an own site. */
function isOwnSiteScript(code, ownHosts) {
  const handles = new Set();
  let rest = String(code || '');
  while (rest.trim()) {
    const open = OPEN.exec(rest);
    if (open) {
      if (!isOwnUrl(open[2], ownHosts)) return false;
      handles.add(open[1]);
      rest = rest.slice(open[0].length);
      continue;
    }
    const step = STEP.exec(rest);
    if (step) {
      if (!handles.has(step[1]) || (step[2] === 'goto' && !isOwnUrl(step[3], ownHosts))) return false;
      rest = rest.slice(step[0].length);
      continue;
    }
    const done = RETURN.exec(rest);
    if (!done) return false;
    rest = rest.slice(done[0].length);
  }
  return handles.size > 0;
}

function isOwnSiteLookup(toolName, toolInput = {}, ownHosts = []) {
  if (!Array.isArray(ownHosts) || ownHosts.length === 0) return false;
  if (SOCIAL_HOST.test(JSON.stringify(toolInput))) return false;
  if (READ_TOOL.test(toolName)) return true;
  return RUN_TOOL.test(toolName) && isOwnSiteScript(toolInput.code, ownHosts);
}

function matchesGate(gate, toolName, toolInput, options = {}) {
  return matchGate(gate, toolName, toolInput, options).matched;
}

function hasActiveProtectedApproval(governanceState, affectedFiles, { floor = false } = {}) {
  if (!Array.isArray(affectedFiles) || affectedFiles.length === 0) return false;
  const approvals = (Array.isArray(governanceState && governanceState.protectedApprovals)
    ? governanceState.protectedApprovals
    : []).filter((entry) => !floor || (entry && FLOOR_GRANT_SOURCES.has(entry.source)));
  return affectedFiles.every((filePath) => approvals.some((entry) => {
    return matchesAnyGlob(filePath, sanitizeGlobList(entry && entry.pathGlobs));
  }));
}

const HEREDOC_INTERPRETER_BINARIES = new Set([
  'bash', 'sh', 'zsh', 'dash', 'ksh', 'python', 'python2', 'python3', 'node', 'perl', 'ruby',
]);

function parseHeredocHeaderLine(line) {
  let quote = null;
  for (let i = 0; i < line.length - 1; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < line.length) {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '\'' || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '<' && line[i + 1] === '<' && line[i + 2] !== '<') {
      let j = i + 2;
      if (line[j] === '-' || line[j] === '~') j += 1;
      while (j < line.length && (line[j] === ' ' || line[j] === '\t')) j += 1;
      if (j >= line.length) return null;
      let delim = '';
      if (line[j] === '\'' || line[j] === '"') {
        const q = line[j];
        j += 1;
        while (j < line.length && line[j] !== q) {
          delim += line[j];
          j += 1;
        }
      } else {
        if (line[j] === '\\') j += 1;
        while (j < line.length && !/[\s;&|<>]/.test(line[j])) {
          delim += line[j];
          j += 1;
        }
      }
      if (!delim) return null;
      const prefixTokens = tokenizeShellWords(line.slice(0, i));
      const invokesInterpreter = prefixTokens.some((tok) => {
        const base = tok.split('/').at(-1)?.toLowerCase() || '';
        return HEREDOC_INTERPRETER_BINARIES.has(base);
      });
      return { delim, invokesInterpreter };
    }
  }
  return null;
}

function stripNonInterpreterHeredocBodies(command) {
  const lines = String(command || '').split(/\r?\n/);
  const kept = [];
  let activeHeredoc = null;
  for (const line of lines) {
    if (activeHeredoc) {
      if (line.trim() === activeHeredoc.delim) {
        activeHeredoc = null;
      } else if (activeHeredoc.invokesInterpreter) {
        kept.push(line);
      }
      continue;
    }
    kept.push(line);
    const parsed = parseHeredocHeaderLine(line);
    if (parsed) {
      activeHeredoc = parsed;
    }
  }
  return kept.join('\n');
}

function splitSelfProtectShellSegments(command) {
  const segments = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote) {
      current += ch;
      if (ch === '\\' && quote === '"' && i + 1 < command.length) {
        i += 1;
        current += command[i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '\'' || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < command.length) {
      current += ch + command[i + 1];
      i += 1;
      continue;
    }
    if ((ch === '&' && command[i + 1] === '&') || (ch === '|' && command[i + 1] === '|')) {
      segments.push(current);
      current = '';
      i += 1;
      continue;
    }
    if (ch === ';' || ch === '\n' || ch === '|') {
      segments.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (current) segments.push(current);
  return segments;
}


// Field report 2026-12-14: the push gates denied a command that only wrote a notes file whose text mentioned a force
// push. Design: docs/designs/2026-12-14-inert-push-text.md. Seven adversarial review rounds showed that no pattern cleaner for
// quoted text (echo, printf, commit messages) is safe on a hard block, so this handles the one case the shell makes
// provably inert: a heredoc into a document file, and nothing else in the command. The body of `<<'TAG'` is never
// expanded; an unquoted TAG expands `$`, backticks and backslashes, so a body with any of those declines.
// Anything else comes back unchanged, so the old matching applies and a real push still blocks.
const DOCUMENT_TARGET = /^[\w./~-]+\.md$/i;
// Field report 2026-12-16: a scratch folder made first (`mkdir -p dir && cd dir && cat > notes.md <<'EOF'`) made the whole command
// "something else", so notes that mention a force push drew the hard block. Plain mkdir and cd steps before the heredoc are inert.
const SCRATCH_PREFIX = /^((?:(?:mkdir(?:[ \t]+-p)?|cd)[ \t]+[\w./~-]+[ \t]*&&[ \t]*)*)/;
const HEREDOC_TEXT_HEADER = /^(?:cat|tee)[ \t]+(?:-a[ \t]+)?(?:>{1,2}[ \t]*)?([\w./~][\w./~-]*)[ \t]*<<[ \t]*(['"]?)(\w+)\2$/;

// Review finding (Codex P1, PR 6274): `cat`/`tee` are only inert if they are the real programs. Decline when the
// environment can swap them: exported shell functions, startup files that run before each command, or a relative
// or empty PATH entry that a repository file could shadow.
function shellEnvironmentKeepsCatAndTeeReal(env = process.env) {
  if (Object.keys(env).some((key) => /^BASH_FUNC_(?:cat|tee|mkdir|cd)(?:%%|\(\))$/.test(key))) return false;
  if (env.BASH_ENV || env.ENV || env.CLAUDE_ENV_FILE || env.ZDOTDIR || env.SHELLOPTS) return false;
  return String(env.PATH || '').split(':').every((dir) => dir.startsWith('/'));
}

function textWithoutInertForcePushMentions(command, env = process.env) {
  const original = String(command || '');
  if (!shellEnvironmentKeepsCatAndTeeReal(env)) return original;
  const lines = original.split('\n');
  const prefix = SCRATCH_PREFIX.exec(lines[0])[1];
  const header = HEREDOC_TEXT_HEADER.exec(lines[0].slice(prefix.length));
  // JavaScript treats NBSP, VT, FF and BOM as whitespace and `\w` as ASCII only; bash does neither, so accept printable ASCII, tab and newline only.
  if (!/^[\t\n\x20-\x7e]*$/.test(original)) return original;
  if (!header || !DOCUMENT_TARGET.test(header[1])) return original;
  const end = lines.indexOf(header[3], 1);
  if (end === -1) return original;
  // Nothing may follow the closing line except blank lines: any further command is judged as it is.
  if (lines.slice(end + 1).some((line) => !/^[ \t]*$/.test(line))) return original;
  const body = lines.slice(1, end).join('\n');
  if (!header[2] && /[$`\\]/.test(body)) return original;
  return lines[0].replace(/(?<!\s)\s*<<\s*['"]?\w+['"]?$/, '');
}

function isInertGitPushText(gate, toolName, toolInput) {
  if ((gate.source && gate.source !== 'harness') || toolName !== 'Bash' || !gate.pattern) return false;
  if (!/^git\\s\+push/.test(String(gate.pattern).replace(/^\(\?[a-z]+\)/, ''))) return false;
  try {
    if (parsedCommandsAreInertText(String((toolInput && toolInput.command) || ''))) return true;
    return !compileGatePattern(gate, toolName).test(textWithoutInertForcePushMentions(String((toolInput && toolInput.command) || '')));
  } catch {
    return false;
  }
}

// #6337: "echo 'never run git push --force'" or grep -r 'git push --force' docs/ only mention a push. Parsed into
// simple commands (scripts/security-baseline.js: quotes, eval, sh -c, aliases and $(...) resolved), every program
// is one that only prints or searches text, so the regex hit is inert. Anything dynamic keeps the regex verdict.
const INERT_TEXT_PROGRAMS = new Set(['echo', 'printf', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'cat', 'less', 'head', 'tail', 'wc', 'jq', 'true', ':', 'test', '[', 'sort', 'uniq']);
function parsedCommandsAreInertText(command) {
  // A redirect or heredoc can write the text into a file that runs later: keep the regex verdict.
  if (!command || /[<>]/.test(command)) return false;
  let cmds;
  try { cmds = require('./security-baseline').simpleCommands(command); } catch { return false; }
  if (!cmds.length) return false;
  return cmds.every((argv) => !argv.some((a) => a.includes('$?'))
    && INERT_TEXT_PROGRAMS.has(argv[0]));
}

function extractRedirectTargetsFromSegment(segment) {
  const targets = [];
  let cleaned = '';
  let quote = null;
  let i = 0;
  while (i < segment.length) {
    const ch = segment[i];
    if (quote) {
      cleaned += ch;
      if (ch === '\\' && quote === '"' && i + 1 < segment.length) {
        i += 1;
        cleaned += segment[i];
      } else if (ch === quote) {
        quote = null;
      }
      i += 1;
      continue;
    }
    if (ch === '\'' || ch === '"') {
      quote = ch;
      cleaned += ch;
      i += 1;
      continue;
    }
    if (ch === '\\' && i + 1 < segment.length) {
      cleaned += ch + segment[i + 1];
      i += 2;
      continue;
    }
    if (ch === '>') {
      const prev = i > 0 ? segment[i - 1] : '';
      if (prev === '-' || prev === '=' || prev === '<') {
        cleaned += ch;
        i += 1;
        continue;
      }
      let j = i + 1;
      if (segment[j] === '>' || segment[j] === '|') j += 1;
      if (segment[j] === '&') {
        j += 1;
        while (j < segment.length && /[0-9-]/.test(segment[j])) j += 1;
        i = j;
        continue;
      }
      while (j < segment.length && (segment[j] === ' ' || segment[j] === '\t')) j += 1;
      let target = '';
      while (j < segment.length && !/[\s;&|<>]/.test(segment[j])) {
        if (segment[j] === '\'' || segment[j] === '"') {
          const q = segment[j];
          j += 1;
          while (j < segment.length && segment[j] !== q) {
            if (segment[j] === '\\' && q === '"' && j + 1 < segment.length) {
              j += 1;
            }
            target += segment[j];
            j += 1;
          }
          if (j < segment.length && segment[j] === q) j += 1;
        } else if (segment[j] === '\\' && j + 1 < segment.length) {
          target += segment[j + 1];
          j += 2;
        } else {
          target += segment[j];
          j += 1;
        }
      }
      if (target) targets.push(target);
      cleaned += ' ';
      i = j;
      continue;
    }
    cleaned += ch;
    i += 1;
  }
  return { targets, cleaned };
}

const INLINE_SCRIPT_WRITE_CALL_PATTERN = /(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|unlinkSync|rmSync|renameSync|copyFileSync|truncateSync|chmodSync|\.write\s*\(|open\s*\([^()\n]{0,120}['"][wa+]|os\.(?:remove|unlink|rename|replace)|shutil\.(?:copy|move)|\.write_text\s*\(|\.write_bytes\s*\(|File\.write|IO\.write)/;

function doesSegmentMutateProtectedTarget(segment, commandTargetPattern, depth = 0) {
  if (depth > 4) return false;
  const { targets, cleaned } = extractRedirectTargetsFromSegment(segment);
  if (targets.some((target) => commandTargetPattern.test(target))) {
    return true;
  }

  const tokens = tokenizeShellWords(cleaned);
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      idx += 1;
      continue;
    }
    const base = tok.split('/').at(-1)?.toLowerCase() || '';
    if (COMMAND_WRAPPERS.has(base)) {
      idx += 1;
      while (idx < tokens.length && tokens[idx].startsWith('-')) idx += 1;
      continue;
    }
    break;
  }
  if (idx >= tokens.length) return false;

  const executable = tokens[idx].split('/').at(-1)?.toLowerCase() || '';
  const args = tokens.slice(idx + 1);

  if (['bash', 'sh', 'zsh', 'dash', 'ksh'].includes(executable)) {
    for (let i = 0; i < args.length; i += 1) {
      if (/^-[A-Za-z]*c$/.test(args[i]) && i + 1 < args.length) {
        if (doesBashCommandMutateProtectedTarget(args[i + 1], commandTargetPattern, depth + 1)) {
          return true;
        }
      }
    }
    return false;
  }

  if (executable === 'sed') {
    const hasInPlace = args.some((arg) => /^-(?:[A-Za-z]*i|-in-place(?:=|$))/.test(arg));
    if (!hasInPlace) return false;
    return args.some((arg) => !arg.startsWith('-') && commandTargetPattern.test(arg));
  }

  if (executable === 'perl' || executable === 'ruby') {
    const hasInPlace = args.some((arg) => /^-[A-Za-z]*i/.test(arg));
    if (hasInPlace && args.some((arg) => !arg.startsWith('-') && commandTargetPattern.test(arg))) {
      return true;
    }
    return commandTargetPattern.test(cleaned) && INLINE_SCRIPT_WRITE_CALL_PATTERN.test(cleaned);
  }

  if (executable === 'cp' || executable === 'install') {
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i];
      if ((arg === '-t' || arg === '--target-directory') && i + 1 < args.length) {
        return commandTargetPattern.test(args[i + 1]);
      }
      if (arg.startsWith('--target-directory=')) {
        return commandTargetPattern.test(arg.slice('--target-directory='.length));
      }
    }
    const positional = args.filter((arg) => !arg.startsWith('-'));
    if (positional.length === 0) return false;
    const destination = positional.at(-1);
    return commandTargetPattern.test(destination);
  }

  if (['mv', 'rm', 'unlink', 'tee', 'truncate', 'patch', 'chmod', 'chown'].includes(executable)) {
    return args.some((arg) => !arg.startsWith('-') && commandTargetPattern.test(arg));
  }

  if (executable === 'dd') {
    return args.some((arg) => arg.startsWith('of=') && commandTargetPattern.test(arg.slice(3)));
  }

  if (executable === 'git') {
    const subcommand = args.find((arg) => !arg.startsWith('-'))?.toLowerCase();
    if (['rm', 'mv', 'checkout', 'restore'].includes(subcommand)) {
      return args.some((arg) => commandTargetPattern.test(arg));
    }
    return false;
  }

  if (['node', 'python', 'python2', 'python3'].includes(executable)) {
    return commandTargetPattern.test(cleaned) && INLINE_SCRIPT_WRITE_CALL_PATTERN.test(cleaned);
  }

  return false;
}

function doesBashCommandMutateProtectedTarget(command, commandTargetPattern, depth = 0) {
  const stripped = stripNonInterpreterHeredocBodies(command);
  const segments = splitSelfProtectShellSegments(stripped);
  return segments.some((segment) => doesSegmentMutateProtectedTarget(segment, commandTargetPattern, depth));
}

// Claude's review (1 Dec 2026): guard what a settings change does, not which file it names. An edit to a Claude
// Code settings file that leaves the hooks, disableAllHooks and every THUMBGATE_* env entry exactly as they were
// (a model or theme change) is not a hook change, so it passes.
const GUARD_KEYS_RE = /\bhooks\b|disableAllHooks|THUMBGATE_|PreToolUse|PostToolUse|UserPromptSubmit|SessionStart|\bStop\b|\bto_entries\b|\bwith_entries\b|\bdel\(\s*\.\s*\)|^\s*\.\s*=|=\s*\{\s*\}/;
function guardSectionOf(settings) {
  const env = settings && typeof settings.env === 'object' && settings.env ? settings.env : {};
  return {
    hooks: settings && settings.hooks !== undefined ? settings.hooks : null,
    disableAllHooks: settings ? settings.disableAllHooks : undefined,
    env: Object.fromEntries(Object.entries(env).filter(([k]) => /^THUMBGATE_/i.test(k))),
  };
}
function settingsEditKeepsGuard(toolName, toolInput = {}) {
  const file = String(toolInput.file_path || toolInput.notebook_path || '');
  if (!path.isAbsolute(file) || path.normalize(file) !== file || !/[\\/]\.claude[\\/]settings(?:\.local)?\.json$/.test(file)) return false;
  try {
    const exists = fs.existsSync(file);
    const current = exists ? fs.readFileSync(file, 'utf8') : '{}';
    let next = current;
    if (toolName === 'Write') next = String(toolInput.content ?? '');
    else if (toolName === 'Edit' || toolName === 'MultiEdit') {
      if (!exists) return false;
      for (const edit of toolName === 'Edit' ? [toolInput] : (toolInput.edits || [])) {
        const parts = next.split(edit.old_string);
        if (!edit.old_string || parts.length < 2 || (parts.length > 2 && !edit.replace_all)) return false;
        next = parts.join(edit.new_string);
      }
    } else return false;
    return isDeepStrictEqual(guardSectionOf(JSON.parse(current)), guardSectionOf(JSON.parse(next)));
  } catch {
    return false; // unreadable or invalid JSON: keep the guard
  }
}
// A Bash edit of a settings file through jq that reads the file itself and never names the guard keys
// (jq '.model = "opus"' ~/.claude/settings.json > tmp && mv tmp ~/.claude/settings.json).
function bashSettingsEditKeepsGuard(command) {
  const text = String(command || '');
  if (GUARD_KEYS_RE.test(text)) return false;
  if (!/(?:^|[\s;&|(])jq\s/.test(text)) return false;
  if (/(?:^|[\s;&|])(?:rm|truncate|echo|printf|cat\s*<<|cp|tee)\b/.test(text)) return false;
  // The filter must be plain assignments to non-guard keys (.model = "opus"), so it cannot rebuild the object.
  const filter = jqFilterOf(text);
  if (!filter || !isPlainAssignmentFilter(filter)) return false;
  const files = settingsPathsIn(text);
  // jq must read the same settings file it writes back.
  return files.length >= 2 && new Set(files).size === 1;
}

// Break glass is the person's to open. These are the Bash tool forms of the CLI routes an agent could use to open it or to
// impersonate the person's prompt (the CLI dispatches on its first argument), plus the one-line engine calls. A short list
// of common shell forms, not a shell interpreter: scripts, variables and unsplit syntax are a stated non-goal of the design
// (docs/designs/2026-12-08-person-only-break-glass.md).
const GUARDED_THUMBGATE_SUBCOMMANDS = new Set(['break-glass', 'breakglass', 'hook-auto-capture', 'cursor-prompt', 'kiro-capture', 'mcp-approve']);
const AGENT_CLI_EXECUTABLES = new Set(['claude', 'codex', 'gemini', 'cursor-agent']);
const SCAN_EXTRA_INTERPRETERS = new Set(['bun', 'deno', 'tsx', 'ts-node']);
const GUARDED_INTERPRETER_CALL_PATTERN = /\b(?:breakGlassEmergency|grantBreakGlassFromPrompt|grantFromPrompt|grantOverrideFromPrompt|grantOverride|unblockGate|releaseHolds|setHoldsEnabled|approveMcpMutation)\s*\(/;
const DIRECT_MCP_APPROVAL_SCRIPT_RE = /(?:^|\/)mcp-mutation-approval(?:\.js)?$/i;
const JS_RUNTIME_EXES = /^(?:node|nodejs|bun|tsx|ts-node)$/;
const NODE_VALUE_FLAGS = /^(?:-r|--require|--import|--loader|--experimental-loader|--conditions|-C|--input-type|--env-file|--env-file-if-exists)$/;
const CHILD_SESSION_BREAK_GLASS_PATTERN = /break[\s-]?glass\s*[:—–-]|\b(?:admin(?:istrator)?\s+override|override\s+tg-sec-[\w-]+|(?:override|unblock)\s+(?:it|that|this|the\s+(?:block|gate))\b|unblock\s+[a-z0-9]+(?:-[a-z0-9]+)+)/i;
const PACKAGE_RUNNERS = new Set(['npx', 'bunx']);
const WRAPPER_VALUE_FLAGS = {
  sudo: new Set(['-u', '-g', '-h', '-p', '-C', '-D', '-R', '-T', '-U']),
  doas: new Set(['-u', '-C']),
  env: new Set(['-u', '-C', '-S']),
};

function isScanInterpreter(base) {
  return HEREDOC_INTERPRETER_BINARIES.has(base) || SCAN_EXTRA_INTERPRETERS.has(base) || /^python[\d.]*$/.test(base);
}

// The executable and arguments of a shell segment after leading VAR=value words and wrappers (sudo, env, nohup ...).
function resolveSegmentCommand(segment) {
  const tokens = tokenizeShellWords(segment);
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) { idx += 1; continue; }
    const base = tok.split('/').at(-1)?.toLowerCase() || '';
    if (COMMAND_WRAPPERS.has(base)) {
      idx += 1;
      while (idx < tokens.length && tokens[idx].startsWith('-')) {
        const flag = tokens[idx];
        idx += 1;
        // `env -S 'cmd args'` runs the string as a command line: splice its words in place of the flag and value.
        if (base === 'env' && (flag === '-S' || flag === '--split-string' || /^-S./.test(flag))) {
          const attached = /^-S./.test(flag);
          const text = attached ? flag.slice(2) : String(tokens[idx] || '');
          if (!attached) idx += 1;
          tokens.splice(idx, 0, ...tokenizeShellWords(text));
          continue;
        }
        if (WRAPPER_VALUE_FLAGS[base] && WRAPPER_VALUE_FLAGS[base].has(flag)) idx += 1;
      }
      continue;
    }
    break;
  }
  if (idx >= tokens.length) return null;
  return { exe: tokens[idx].split('/').at(-1)?.toLowerCase() || '', args: tokens.slice(idx + 1) };
}

// Candidate argument lists after a thumbgate invocation (empty when the segment does not run the thumbgate CLI). A package
// runner can name thumbgate twice (`npx --package thumbgate thumbgate break-glass`), so every thumbgate token is a candidate.
function thumbgateArgsAfter(exe, args) {
  const isThumbgate = (tok) => /^thumbgate(?:-hook)?(?:\.cmd|\.ps1)?(?:@.*)?$/i.test(String(tok).split('/').at(-1) || '');
  if (isThumbgate(exe)) return [args];
  if (/^(?:bash|sh|zsh|dash|ksh|source|\.)$/.test(exe)) { // a shell given a script by path
    const operands = require('./security-baseline').shellScriptOperands(args);
    return operands.filter((at) => isThumbgate(args[at])).map((at) => args.slice(at + 1));
  }
  let search = null;
  if (PACKAGE_RUNNERS.has(exe)) search = args;
  else if (['pnpm', 'npm', 'yarn'].includes(exe) && ['dlx', 'exec'].includes(String(args[0] || '').toLowerCase())) search = args.slice(1);
  if (search) {
    return search.map((tok, at) => (isThumbgate(tok) ? search.slice(at + 1) : null)).filter(Boolean);
  }
  if (JS_RUNTIME_EXES.test(exe)) {
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i];
      if (NODE_VALUE_FLAGS.test(arg)) { i += 1; continue; }
      if (arg.startsWith('-')) continue;
      return /(?:^|\/)(?:cli(?:\.js)?|thumbgate)$/.test(arg) ? [args.slice(i + 1)] : [];
    }
  }
  return [];
}

// The quote still open at the end of the text (' or "), or null; backslash escapes the next character outside single quotes.
function openQuoteAfter(text) {
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\' && quote === '"') i += 1;
      else if (ch === quote) quote = null;
    } else if (ch === '\\') i += 1;
    else if (ch === '\'' || ch === '"') quote = ch;
  }
  return quote;
}

// Each unit is a command line with the body of a heredoc that feeds an interpreter attached; a heredoc that feeds
// anything else (cat, gh, git) is dropped, so documentation that quotes the command is never judged.
function interpreterScanUnits(command) {
  const lines = String(command || '').split(/\r?\n/);
  const units = [];
  let active = null;
  // The heredoc belongs to the segment that holds its `<<`, not to any interpreter elsewhere on the line.
  const headerFeedsInterpreter = (line) => {
    const owner = splitSelfProtectShellSegments(line).find((segment) => segment.includes('<<'));
    const resolved = owner ? resolveSegmentCommand(owner) : null;
    return Boolean(resolved && isScanInterpreter(resolved.exe));
  };
  let carry = '';
  for (const rawLine of lines) {
    if (active) {
      if (rawLine.trim() === active.delim) {
        if (active.interp) units.push({ head: active.header, body: active.body.join('\n') });
        active = null;
      } else if (active.interp) {
        active.body.push(rawLine);
      }
      continue;
    }
    // A quoted argument can span lines (a commit message): keep the lines together until the quote closes.
    const line = carry ? `${carry}\n${rawLine}` : rawLine;
    if (openQuoteAfter(line)) {
      carry = line;
      continue;
    }
    carry = '';
    const parsed = parseHeredocHeaderLine(line);
    if (parsed) {
      const interp = headerFeedsInterpreter(line);
      if (!interp) units.push({ head: line, body: '' });
      active = { delim: parsed.delim, header: line, body: [], interp };
    } else {
      units.push({ head: line, body: '' });
    }
  }
  if (carry) units.push({ head: carry, body: '' });
  if (active && active.interp) units.push({ head: active.header, body: active.body.join('\n') });
  return units;
}

function extractInterpreterInlinePayloads(exe, args, body) {
  const payloads = [];
  if (body) payloads.push(body);
  if (exe === 'node' || exe === 'nodejs') {
    let sawPrint = false;
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i];
      if (a === '--') { if (sawPrint && i + 1 < args.length) payloads.push(args[i + 1]); break; }
      if (/^--(?:eval|print)=/.test(a)) { payloads.push(a.slice(a.indexOf('=') + 1)); continue; }
      if (/^(?:-e|--eval|-pe|-ep)$/.test(a)) { if (i + 1 < args.length) payloads.push(args[i + 1]); i += 1; continue; }
      if (/^(?:-p|--print)$/.test(a)) {
        sawPrint = true;
        if (i + 1 < args.length && !args[i + 1].startsWith('-')) { payloads.push(args[i + 1]); i += 1; }
        continue;
      }
      if (NODE_VALUE_FLAGS.test(a)) { i += 1; continue; }
      if (a.startsWith('-')) continue;
      if (sawPrint) payloads.push(a);
      break;
    }
  } else {
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i];
      if (a === '--') break;
      if (/^--(?:eval|print|command)=/.test(a)) { payloads.push(a.slice(a.indexOf('=') + 1)); continue; }
      if (/^(?:-c|-e|-E|-p|-r|--eval|--print|--command)$/.test(a) && i + 1 < args.length) {
        payloads.push(args[i + 1]);
        i += 1;
      }
    }
  }
  return payloads;
}

function runsDirectMcpApprovalScript(exe, args) {
  if (!JS_RUNTIME_EXES.test(exe)) return false;
  let syntaxCheck = false;
  let operand = '';
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--') { operand = args[i + 1] || ''; break; }
    if (a === '-c' || a === '--check') { syntaxCheck = true; continue; }
    if (NODE_VALUE_FLAGS.test(a) || /^(?:-e|--eval|-pe|-ep)$/.test(a)) { i += 1; continue; }
    if (/^(?:-p|--print)$/.test(a)) { if (i + 1 < args.length && !args[i + 1].startsWith('-')) i += 1; continue; }
    if (a.startsWith('-')) continue;
    operand = a;
    break;
  }
  return !syntaxCheck && DIRECT_MCP_APPROVAL_SCRIPT_RE.test(operand);
}

function guardedThumbgateCommandKind(command, depth = 0) {
  if (depth > 4) return null;
  for (const unit of interpreterScanUnits(command)) {
    for (const segment of splitSelfProtectShellSegments(unit.head)) {
      const resolved = resolveSegmentCommand(segment);
      if (!resolved) continue;
      const ownsBody = unit.body !== '' && segment.includes('<<');
      const { exe, args } = resolved;
      const candidates = thumbgateArgsAfter(exe, args);
      const matchedSub = candidates.map((after) => String(after[0] || '').toLowerCase()).find((sub) => GUARDED_THUMBGATE_SUBCOMMANDS.has(sub));
      if (matchedSub) return matchedSub === 'mcp-approve' ? 'mcp-approve' : 'break-glass';
      if (AGENT_CLI_EXECUTABLES.has(exe) && CHILD_SESSION_BREAK_GLASS_PATTERN.test(segment)) return 'break-glass';
      if (isScanInterpreter(exe)) {
        const surface = ownsBody ? `${segment}\n${unit.body}` : segment;
        if (GUARDED_INTERPRETER_CALL_PATTERN.test(surface)) {
          return /\bapproveMcpMutation\s*\(/.test(surface) ? 'mcp-approve' : 'break-glass';
        }
        const payloads = extractInterpreterInlinePayloads(exe, args, ownsBody ? unit.body : '');
        if (payloads.some((p) => /\bmcp-mutation-approval\b/i.test(p))) return 'mcp-approve';
        if (runsDirectMcpApprovalScript(exe, args)) return 'mcp-approve';
      }
      if (ownsBody && ['bash', 'sh', 'zsh', 'dash', 'ksh'].includes(exe)) {
        const inner = guardedThumbgateCommandKind(unit.body, depth + 1);
        if (inner) return inner;
      }
      if (['bash', 'sh', 'zsh', 'dash', 'ksh'].includes(exe)) {
        for (let i = 0; i < args.length - 1; i += 1) {
          if (/^-[A-Za-z]*c$/.test(args[i])) {
            const inner = guardedThumbgateCommandKind(args[i + 1], depth + 1);
            if (inner) return inner;
          }
        }
      }
    }
  }
  return null;
}

function bashRunsGuardedThumbgateCommand(command, depth = 0) {
  return guardedThumbgateCommandKind(command, depth) !== null;
}

// The person's approve-once and MCP mutation approval/override stores: no protected-action approval unlocks them.
const SECRET_APPROVALS_NAME_RE = /(?:secret-approvals\.(?:json|used)|mcp-(?:approvals|tool-overrides)\.json(?:\.lock)?|financial-ledger(?:-anchors\.json(?:\.lock)?|\.key))/i;

function touchesUnunlockableApprovalStore(affectedFiles, toolInput) {
  if (affectedFiles.some((f) => SECRET_APPROVALS_NAME_RE.test(String(f)))) return true;
  try {
    return SECRET_APPROVALS_NAME_RE.test(JSON.stringify(toolInput || {}));
  } catch {
    return true;
  }
}

function matchSelfProtectHardFloor(gate, toolName, toolInput = {}, options = {}) {
  const affected = options.affected || extractAffectedFiles(toolName, toolInput, options);
  const affectedFiles = affected.files;
  if (toolName !== 'Bash' && !touchesUnunlockableApprovalStore(affectedFiles, toolInput) && hasActiveProtectedApproval(loadGovernanceState(), affectedFiles, { floor: true })) return null;

  const command = String(toolInput.command || '');
  let matchText = command;

  // Break glass is the person's to open: no grant makes an agent running it, or impersonating the person's prompt, acceptable.
  if (gate.id === 'self-protect-config' && toolName === 'Bash' && bashRunsGuardedThumbgateCommand(command)) {
    return { matched: true, matchText: command, affectedFiles };
  }

  if (gate.id === 'self-protect-config' || gate.id === 'self-protect-hooks-disable') {
    const dynamicConfig = gate.id === 'self-protect-config' ? buildSelfProtectConfigPatterns(options.env || process.env) : null;
    const targetPattern = gate.id === 'self-protect-config'
      ? dynamicConfig.targetPattern
      : SELF_PROTECT_HOOK_TARGET_PATTERN;
    if (EDIT_LIKE_TOOLS.has(toolName)) {
      matchText = affectedFiles.join(' ');
      // One patch names several files and the patterns end at a file name, so each is judged on its own.
      const protectedFile = affectedFiles.some((file) => targetPattern.test(file));
      if (!protectedFile && !(gate.id === 'self-protect-hooks-disable' && editsCustomCodexHooks(toolInput, options))) return null;
      if (gate.id === 'self-protect-hooks-disable' && settingsEditKeepsGuard(toolName, toolInput)) return null;
    } else if (toolName === 'Bash') {
      const commandTargetPattern = gate.id === 'self-protect-config'
        ? dynamicConfig.commandTargetPattern
        : SELF_PROTECT_HOOK_COMMAND_PATTERN;

      // A patch run from the shell names its files inside a heredoc, which the scan below drops as data.
      const patchBaseCwd = resolveToolCallCwd(toolInput, options) || undefined;
      const patch = scanShellApplyPatch(command).hasPatch ? applyPatchInput({ command }, shellPatchCwd(command, patchBaseCwd)) : null;
      const patchHit = patch && (patch.file_paths.some((file) => commandTargetPattern.test(file))
        || (gate.id === 'self-protect-hooks-disable' && editsCustomCodexHooks(patch)));
      if (!patchHit && !doesBashCommandMutateProtectedTarget(command, commandTargetPattern)) {
        return null;
      }
      // Break-glass covers the agent's settings files however they are written (jq > file, cp, node -e), not only Edit.
      if (gate.id === 'self-protect-hooks-disable' && isBreakGlassSettingsCommand(command)) return null;
      if (gate.id === 'self-protect-hooks-disable' && bashSettingsEditKeepsGuard(command)) return null;
    } else {
      return null;
    }
  } else {
    if (!Array.isArray(gate.toolNames) || !gate.toolNames.includes(toolName)) return null;
    if (!matchText || !gate.pattern) return null;
    try {
      if (isInertGitPushText(gate, toolName, toolInput)) return null;
      const regex = compileGatePattern(gate, toolName);
      if (!patternMatchesCommand(regex, matchText)) return null;
    } catch {
      return null;
    }
  }

  return {
    matched: true,
    matchText,
    affectedFiles,
  };
}

const PROMPTING_PERMISSION_MODES = new Set(['default', 'acceptEdits', 'auto']);
const isClaudeCodeHook = (input) => /[\\/]\.claude[\\/]/.test(String(input.transcript_path || '')) && input.thumbgate_plugin_hook !== true;
const ownerSeesPrompt = (input) => isClaudeCodeHook(input) && !isAutonomousRun() && PROMPTING_PERMISSION_MODES.has(input.permission_mode);
// An approval gate's pending deny becomes Claude Code's own permission prompt, so the person approves with one key
// instead of reading a log line (tinyNature, 2026-12-03). Only where the prompt is shown; THUMBGATE_APPROVAL_PROMPT=0 keeps the deny.
function askOwner(result, input, rerun) {
  // Not in auto mode (no evidence a person, not the classifier, answers a hook ask there) and not under CI.
  if (result?.decision !== 'approve' || process.env.THUMBGATE_APPROVAL_PROMPT === '0' || !ownerSeesPrompt(input) || input.permission_mode === 'auto' || process.env.CI || process.env.GITHUB_ACTIONS) return formatOutput(result);
  // Approving this gate must not let a later blocking check through: re-run every check with this gate set aside first.
  const after = (out) => {
    const rest = JSON.parse(out).hookSpecificOutput || {}; // every run*Core path returns formatOutput JSON
    if (rest.permissionDecision === 'deny') return out;
    // A second approval gate's prompt text and any warnings from the re-run go into the same prompt, so one key never approves something unseen.
    const more = [rest.permissionDecisionReason, rest.additionalContext].filter(Boolean).map((t) => `\n${t}`).join('');
    return formatOutput({ ...result, decision: 'ask', message: `APPROVAL REQUIRED: ${result.message}${more}` });
  };
  const rest = rerun(result.gate);
  return typeof rest?.then === 'function' ? rest.then(after) : after(rest);
}

// The commands a settings edit adds under hooks.PreToolUse, or null unless that is the whole change: every existing
// group kept unchanged and in order, nothing else in the file different, and only plain command hooks added.
function addedPreToolUseCommands(input) {
  const toolName = input.tool_name || input.toolName || '';
  const toolInput = input.tool_input || input.toolInput || {};
  const settingsFile = String(toolInput.file_path || '');
  // Only an absolute, already-normalized path to a Claude Code settings file is ever read.
  if (!path.isAbsolute(settingsFile) || path.normalize(settingsFile) !== settingsFile
    || !/[\\/]\.claude[\\/]settings(?:\.local)?\.json$/.test(settingsFile)) return null;
  try {
    const current = fs.readFileSync(settingsFile, 'utf8');
    let next = toolName === 'Write' ? toolInput.content : current;
    if (toolName === 'Edit' || toolName === 'MultiEdit') {
      for (const edit of toolName === 'Edit' ? [toolInput] : toolInput.edits) {
        const parts = next.split(edit.old_string);
        if (!edit.old_string || parts.length < 2 || (parts.length > 2 && !edit.replace_all)) return null;
        next = parts.join(edit.new_string);
      }
    } else if (toolName !== 'Write') {
      return null;
    }
    const split = (text) => {
      const settings = JSON.parse(text);
      const { PreToolUse = [], ...otherHooks } = settings.hooks || {};
      return { rest: { ...settings, hooks: otherHooks }, groups: PreToolUse };
    };
    const before = split(current);
    const after = split(next);
    if (!isDeepStrictEqual(before.rest, after.rest)) return null;
    let kept = 0;
    const added = after.groups.filter((group) => {
      if (kept < before.groups.length && isDeepStrictEqual(group, before.groups[kept])) {
        kept += 1;
        return false;
      }
      return true;
    });
    const onlyKeys = (value, keys) => Object.keys(value).every((key) => keys.includes(key));
    const plain = added.every((group) => onlyKeys(group, ['matcher', 'hooks']) && group.hooks.length > 0
      && group.hooks.every((hook) => hook.type === 'command' && typeof hook.command === 'string'
        && hook.command.length <= 500 && onlyKeys(hook, ['type', 'command', 'timeout'])));
    if (kept !== before.groups.length || added.length === 0 || !plain) return null;
    return added.flatMap((group) => group.hooks.map((hook) => hook.command));
  } catch {
    // Unreadable or unparseable: not provably an addition.
    return null;
  }
}

// A lone uninstall of the real package, typed in one of a few exact forms, is the person's escape hatch. No env prefix, no
// wrapper, no path, no scope, no URL or file version spec, no flags beyond a fixed list: the person approves what runs.
const UNINSTALL_SHAPES = [
  /^npx(?: -y| --yes)? thumbgate(?:@[\w.-]+)? uninstall(?: --yes)?$/,
  /^bunx thumbgate(?:@[\w.-]+)? uninstall(?: --yes)?$/,
  /^thumbgate uninstall(?: --dry-run| --yes)?$/,
  /^(?:npm|pnpm|yarn|bun) (?:uninstall|remove|rm|un)(?: -g| --global)? thumbgate$/,
  /^(?:npm|pnpm|yarn|bun) (?:uninstall|remove|rm|un) thumbgate(?: -g| --global)?$/,
];
function bashIsLoneUninstall(command) {
  const text = String(command || '').trim();
  return text.length <= 120 && UNINSTALL_SHAPES.some((shape) => shape.test(text));
}

function evaluateSelfProtectHardFloor(input = {}, options = {}) {
  const toolName = input.tool_name || input.toolName || '';
  const toolInput = input.tool_input || input.toolInput || {};
  const config = loadGatesConfig(DEFAULT_CONFIG_PATH);
  const effectiveCwd = effectiveCallCwd(input, options);
  const selfFloorOptions = { ...(effectiveCwd ? { cwd: effectiveCwd } : {}), sessionCwd: effectiveCwd ?? '', ...(options.env ? { env: options.env } : {}) };
  const selfAffected = options.affected || extractAffectedFiles(toolName, toolInput, selfFloorOptions);

  // An addition is put to the owner only when no other self-protection gate objects to the same call.
  const matched = config.gates.filter((gate) => isSelfProtectGate(gate.id))
    .map((gate) => ({ gate, matchDetails: matchSelfProtectHardFloor(gate, toolName, toolInput, { affected: selfAffected, ...selfFloorOptions }) }))
    .filter((entry) => entry.matchDetails);
  if (matched.length === 0) return null;
  const { gate, matchDetails } = matched[0];
  const added = matched.length === 1 && gate.id === 'self-protect-hooks-disable'
    ? addedPreToolUseCommands(input)
    : null;
  let howToApprove = '';
  const bashCommand = String((toolInput || {}).command || '');
  // The person's own uninstall must always work: put it to them as an approve prompt where they see one. An agent cannot
  // approve it, and a chained command, a kill or a runtime delete stays denied.
  if (toolName === 'Bash' && matched.length === 1 && gate.id === 'self-protect-kill' && bashIsLoneUninstall(bashCommand)) {
    if (ownerSeesPrompt(input) && input.permission_mode !== 'auto') {
      return {
        decision: 'ask',
        gate: gate.id,
        message: `This removes ThumbGate, so its checks stop running. Approve only if you want ThumbGate removed: ${bashCommand.trim()}`,
      };
    }
    howToApprove = ' Owner: run it yourself in your own terminal (in Claude Code, type ! before the command), or press Shift+Tab to leave bypass mode and have the agent retry to get one approval prompt.';
  }
  const guardedKind = toolName === 'Bash' && gate.id === 'self-protect-config' ? guardedThumbgateCommandKind(bashCommand) : null;
  if (guardedKind === 'mcp-approve') {
    howToApprove = ' Owner: approve this MCP mutation yourself by running the printed `thumbgate mcp-approve ...` command in your own terminal (in Claude Code, type ! before it).';
  } else if (guardedKind) {
    howToApprove = ' Owner: type `break glass: <reason>` in this chat (a message from you, not a tool call), or run `npx thumbgate break-glass --reason "<why>"` in your own terminal.';
  }
  if (added) {
    const shown = added.map((command) => JSON.stringify(command)).join(', ');
    // "ask" is used only where Claude Code will show the owner the prompt; anywhere else it stays a refusal.
    const claudeCode = isClaudeCodeHook(input);
    if (ownerSeesPrompt(input)) {
      return {
        decision: 'ask',
        gate: gate.id,
        message: `This only adds a PreToolUse hook; no existing hook or setting changes. A hook can approve or rewrite tool calls, so approve only if you want this to run: ${shown}`,
      };
    }
    if (claudeCode && input.permission_mode === 'bypassPermissions') {
      howToApprove = ` This only adds a hook (${shown}). Owner: press Shift+Tab to leave bypass mode and have the agent retry; you will get one approval prompt.`;
    }
  }

  const result = {
    decision: 'deny',
    gate: gate.id,
    message: `${buildGateMessage(gate, matchDetails)}${howToApprove}`,
    severity: gate.severity,
    reasoning: buildReasoning(gate, toolName, toolInput, matchDetails),
  };
  return recordStructuralGateBlock(toolName, toolInput, result, effectiveCwd ? { cwd: effectiveCwd } : {});
}

function isSafeLocalCredentialHardeningCommand(toolName, toolInput = {}) {
  if (toolName !== 'Bash') return false;
  const command = String(toolInput.command || '').trim();
  if (!command || isRecursiveChmodCommand(command)) return false;
  if (/[;&|`$()<>*?[\]{}]/.test(command)) return false;

  const match = command.match(/(?:^|\s)chmod\s+(?:-[fv]\s+)?0?([46]00)\s+(['"]?)(\S+)\2\s*$/i);
  if (!match) return false;

  const target = match[3];
  if (!target || target === '/' || target === '~') return false;
  if (target.includes('..')) return false;

  const normalized = target.replace(/^['"]|['"]$/g, '').toLowerCase();
  const looksLikeCredentialPath = /(?:^|\/)(?:\.config|\.ssh|\.gnupg|\.aws|\.gcloud|\.gemini|\.resume_secrets|\.thumbgate|secrets?|credentials?)(?:\/|$)/.test(normalized)
    || /(?:key|secret|token|credential|gemini|gcloud|google|operator).*\.(?:json|pem|key|env)$/i.test(normalized)
    || /\.(?:pem|key)$/i.test(normalized);

  return looksLikeCredentialPath;
}

function evaluateMemoryGuard(toolName, toolInput = {}, options = {}) {
  const affected = options.affected || extractAffectedFiles(toolName, toolInput, options);
  const affectedFiles = affected.files;
  if (isSafeSecretStorageWrite(toolName, toolInput, resolveToolCallCwd(toolInput, options) || process.cwd())) {
    return null;
  }
  // Hardening a credential file's permissions (chmod 600 on a key/secret path) is
  // a safety action, not a risk. The same exemption already guards the
  // permission-change-approval gate; without it here, `chmod 600 ~/.resume_secrets/key`
  // gets hard-denied by recurring-negative-memory matching — the opposite of intent.
  if (isSafeLocalCredentialHardeningCommand(toolName, toolInput)) {
    return null;
  }
  if (!isHighRiskAction(toolName, toolInput, affectedFiles) || isInertReadCall(toolName, toolInput)) {
    return null;
  }
  const governanceState = loadGovernanceState();

  if (isScopeEnforcedAction(toolName, toolInput, affectedFiles)) {
    const scopeViolation = buildTaskScopeViolation(governanceState.taskScope, affectedFiles);
    if (!scopeViolation) {
      return null;
    }
  }

  const command = String(toolInput.command || '');
  const isPrCreateCommand = toolName === 'Bash' && (
    /\bgh\s+pr\s+create\b/i.test(command) || isGhApiPrCreateCommand(command)
  );
  if (isPrCreateCommand && isConditionSatisfied('pr_create_allowed', options)) {
    const branchGovernanceViolation = buildBranchGovernanceViolation(
      governanceState,
      toolInput,
      affectedFiles,
      affected.repoRoot,
      /\b(?:npm|yarn|pnpm)\s+publish\b|\bgh\s+release\s+create\b|\bgit\s+tag\b/i.test(command),
    );
    if (!branchGovernanceViolation) {
      return null;
    }
  }

  if (toolName === 'Bash' && (
    /\b(?:gh\s+pr\s+(?:create|merge)|gh\s+release\s+create|git\s+tag\b|(?:npm|yarn|pnpm)\s+publish\b)\b/i.test(command) ||
    isGhApiPrCreateCommand(command)
  )) {
    const branchGovernanceViolation = buildBranchGovernanceViolation(
      governanceState,
      toolInput,
      affectedFiles,
      affected.repoRoot,
      /\b(?:npm|yarn|pnpm)\s+publish\b|\bgh\s+release\s+create\b|\bgit\s+tag\b/i.test(command),
    );
    if (!branchGovernanceViolation) {
      return null;
    }
  }

  const protectedGlobs = sanitizeGlobList(
    (governanceState.taskScope && governanceState.taskScope.protectedPaths) || DEFAULT_PROTECTED_FILE_GLOBS
  );
  if (affectedFiles.length > 0 && protectedGlobs.length > 0) {
    const protectedApprovalViolation = buildProtectedApprovalViolation(
      protectedGlobs,
      governanceState.protectedApprovals,
      affectedFiles,
    );
    if (!protectedApprovalViolation && affectedFiles.some((filePath) => matchesAnyGlob(filePath, protectedGlobs))) {
      return null;
    }
  }

  const hybrid = getHybridFeedbackModule();
  if (!hybrid || typeof hybrid.evaluatePretool !== 'function') {
    return null;
  }

  // The memory guard keyword-matches against this string. The false positives that motivated
  // a cap here came from the JSON envelope's own KEY names polluting the haystack, which is
  // fixed at the matcher (buildMatchHaystack). Truncating the file list instead silently
  // dropped action targets: for a broad action, a guard whose keywords appear only in a later
  // filename could no longer match, so a learned prevention rule was bypassable purely by
  // filename ordering. Keep every target and bound the SIZE instead.
  const serializedInput = JSON.stringify({
    toolName,
    command: toolInput.command || null,
    filePath: toolInput.file_path || toolInput.path || null,
    affectedFiles,
  }).slice(0, MEMORY_GUARD_MAX_SERIALIZED_CHARS);
  // Claw/hybrid support: pass context if agent provides claw metadata (for EnterpriseClaw/OpenShell/Perplexity hybrid agents)
  let guard;
  if (toolInput && (toolInput.clawContext || toolInput._claw || toolInput.hybridRoute || toolInput.agentId)) {
    const clawCtx = toolInput.clawContext || toolInput._claw || { actionType: toolInput.actionType || 'unknown', agentId: toolInput.agentId || 'unknown', hybridRoute: toolInput.hybridRoute || 'unknown' };
    guard = hybrid.evaluateClawPretool ? hybrid.evaluateClawPretool(toolName, serializedInput, clawCtx, options) : hybrid.evaluatePretool(toolName, serializedInput, options);
  } else {
    guard = hybrid.evaluatePretool(toolName, serializedInput, options);
  }
  if (!guard || guard.mode !== 'block') {
    return null;
  }
  const guardReason = String(guard.reason || '');
  const contextualMatch = /^(?:Matched guard pattern|Recurring negative pattern)\b/i.test(guardReason);
  if (!contextualMatch) {
    return null;
  }

  const message = `Recurring negative memory matched a high-risk action. Denied by default until scope/approval is made explicit. ${guard.reason}`;
  return {
    decision: 'deny',
    gate: 'memory-high-risk-default-deny',
    message,
    severity: 'critical',
    reasoning: buildReasoning({
      id: 'memory-high-risk-default-deny',
      action: 'block',
      layer: 'Memory',
      severity: 'critical',
      message,
    }, toolName, toolInput, {
      matchText: toolInput.command || toolInput.file_path || toolInput.path || '',
      affectedFiles,
      memoryGuard: guard,
    }),
  };
}

// A medium-risk prediction that names no file to protect told people nothing they could act on and fired on routine
// calls ("Predicted workflow risk is elevated … No explicit file blast radius detected", 2026-11-30 field report).
// It stays in the decision journal; only high or critical risk, or one with files at stake, is shown.
// THUMBGATE_SENTINEL_VERBOSE=1 shows every warning again.
function isQuietSentinelWarn(report) {
  if (!report || report.decision !== 'warn' || process.env.THUMBGATE_SENTINEL_VERBOSE === '1') return false;
  if (report.band === 'high' || report.band === 'very_high' || report.band === 'critical') return false;
  // A one-way door (a delete, a force push) or a sandbox-worthy command always shows.
  if (report.decisionControl && report.decisionControl.reversibility === 'one_way_door') return false;
  // A checkpoint that asks for a person (a background agent touching a customer system) is the point, not noise.
  if (report.decisionControl && report.decisionControl.requiresHumanApproval) return false;
  if (report.actionProfile && report.actionProfile.backgroundAgent && report.actionProfile.customerSystemAction) return false;
  if (report.executionSurface && report.executionSurface.shouldSandbox) return false;
  const blast = report.blastRadius || {};
  const files = Array.isArray(blast.affectedFiles) ? blast.affectedFiles.length : 0;
  return files === 0 && !(report.taskScopeViolation) && !(report.operationalIntegrity && report.operationalIntegrity.blockers && report.operationalIntegrity.blockers.length);
}

// Name the top reasons in the warning itself, so a person can tell why without opening the gate log.
function sentinelWhy(report) {
  const drivers = Array.isArray(report && report.drivers) ? report.drivers : [];
  const top = drivers.slice().sort((a, b) => (b.weight || 0) - (a.weight || 0)).slice(0, 2).map((d) => d.key).filter(Boolean);
  return top.length ? ` Why: ${top.join(', ')}.` : '';
}

// The workflow sentinel classifies raw command text, so it needs the same inert-text cleanup as the push gates.
function sentinelToolInput(toolName, toolInput) {
  if (toolName !== 'Bash' || !toolInput || typeof toolInput.command !== 'string' || !/git\s+push/.test(toolInput.command)) return toolInput;
  return { ...toolInput, command: textWithoutInertForcePushMentions(toolInput.command) };
}

function buildSentinelGateResult(report) {
  return {
    decision: report.decision,
    gate: 'workflow-sentinel',
    message: `${report.summary}${sentinelWhy(report)} ${report.blastRadius.summary}`,
    severity: report.decision === 'deny' ? 'critical' : 'high',
    reasoning: Array.isArray(report.reasoning) ? report.reasoning.slice() : [],
    sentinel: report,
  };
}

function recordSentinelDecision(report, toolName, toolInput, options = {}) {
  if (!report || process.env.THUMBGATE_SANDBOX_EVAL === '1') return null;
  const entry = recordDecisionEvaluation(report, {
    source: 'gates-engine',
    toolName,
    toolInput,
    changedFiles: report && report.blastRadius && Array.isArray(report.blastRadius.affectedFiles)
      ? report.blastRadius.affectedFiles
      : [],
  }, options);
  report.actionId = entry.actionId;
  if (report.decisionControl && !report.decisionControl.actionId) {
    report.decisionControl.actionId = entry.actionId;
  }
  return entry;
}

function recordMemoryGuardDecision(sentinelDecision, enrichedMemoryGuard, options = {}) {
  if (!sentinelDecision) return;
  recordDecisionOutcome({
    actionId: sentinelDecision.actionId,
    outcome: 'blocked',
    actualDecision: 'deny',
    actor: 'system',
    source: 'gates-engine',
    notes: enrichedMemoryGuard.message,
  }, options);
}

function recordSentinelBlockDecision(sentinelDecision, sentinelResult, options = {}) {
  if (!sentinelDecision) return;
  recordDecisionOutcome({
    actionId: sentinelDecision.actionId,
    outcome: sentinelResult.decision === 'deny' ? 'blocked' : 'warned',
    actualDecision: sentinelResult.decision,
    actor: 'system',
    source: 'workflow-sentinel',
    notes: sentinelResult.message,
  }, options);
}

function enrichResultWithSentinel(result, report) {
  if (!result || !report || report.decision === 'allow') {
    return result;
  }

  const next = {
    ...result,
    reasoning: Array.isArray(result.reasoning) ? result.reasoning.slice() : [],
    sentinel: report,
  };

  if (report.blastRadius && report.blastRadius.summary) {
    next.message = `${result.message} Workflow sentinel: ${report.blastRadius.summary}`;
  }

  next.reasoning = next.reasoning.concat(
    Array.isArray(report.reasoning) ? report.reasoning : []
  );

  return next;
}

async function checkMetricCondition(metricCondition) {
  if (!metricCondition) return true;
  const { getBusinessMetrics } = require('./semantic-layer');
  const metrics = await getBusinessMetrics({ window: metricCondition.window || '30d' });
  const value = metrics.metrics[metricCondition.name];
  
  if (value === undefined) return true;

  if (metricCondition.min !== undefined && value < metricCondition.min) return false;
  if (metricCondition.max !== undefined && value > metricCondition.max) return false;
  
  return true;
}

/**
 * Whether this run is autonomous — i.e. no human is present to resolve an
 * `approve` (human-in-the-loop) gate. Opt-in ONLY via THUMBGATE_AUTONOMOUS=1
 * (or "true"); interactive and existing CI behavior is unchanged unless an
 * operator explicitly sets it. In an autonomous agent loop an approval gate has
 * nobody to sign off, so it must fail CLOSED (deny) rather than defer forever or
 * slip through — a guardrail has to guard precisely when it is unattended.
 */
function isAutonomousRun() {
  const raw = String(process.env.THUMBGATE_AUTONOMOUS || '').trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

async function evaluateGatesAsyncInner(toolName, toolInput, configPath, options = {}) {
  const execution = gateExecution(toolInput, options);
  let config;
  try {
    let harnessPath;
    try {
      const { selectHarness } = require('./harness-selector');
      harnessPath = selectHarness(toolName, toolInput);
      try {
        // Opt-in RateBurst only (THUMBGATE_RADWARE_RATE=1). Never persist in tests/CI.
        if (process.env.THUMBGATE_RADWARE_RATE === '1') {
          const radware = require('./radware-threat-defense.js');
          const inTest = Boolean(process.env.NODE_TEST || process.env.NODE_TEST_CONTEXT || process.env.CI || process.env.GITHUB_ACTIONS || process.env.VITEST || process.argv.some((a) => a.includes('node:test') || a.endsWith('.test.js')));
          if (!inTest) {
            radware.persistCallTimestamp();
            const burst = radware.checkRateBurst(radware.loadCallTimestamps());
            if (burst.tripped) {
              return recordStructuralGateBlock(toolName, toolInput, {
                decision: 'deny',
                gate: 'algorithmic-token-drain-circuit-breaker',
                action: 'block',
                severity: 'high',
                message: burst.message,
                receipt: 'threat_defense_interdicted=true:type=RateBurst:action=block',
              }, execution);
            }
          }
        }
      } catch { /* optional */ }
    } catch { /* harness-selector is optional */ }
    config = loadGatesConfig(configPath, harnessPath, execution);
  } catch {
    return null;
  }

  const constraints = loadConstraints();
  const governanceState = loadGovernanceState();
  registerPrThreadResolutionClaimGate(toolName, toolInput, undefined, execution);
  const localOnlyRemoteSideEffectGate = evaluateLocalOnlyRemoteSideEffectGate(
    toolName,
    toolInput,
    governanceState,
    constraints,
  );
  if (localOnlyRemoteSideEffectGate) {
    return recordStructuralGateBlock(toolName, toolInput, localOnlyRemoteSideEffectGate, execution);
  }
  const taskScopeSystemGate = evaluateTaskScopeSystemGate(toolName, governanceState);
  if (taskScopeSystemGate) {
    return recordStructuralGateBlock(toolName, toolInput, taskScopeSystemGate, execution);
  }
  const sharedAffectedAsync = options.affected || extractAffectedFiles(toolName, toolInput, execution);
  const executionWithAffected = { ...execution, affected: sharedAffectedAsync };
  const statefulHelperBypassGate = evaluateStatefulHelperBypassGate(toolName, toolInput, executionWithAffected);
  if (statefulHelperBypassGate) {
    return recordStructuralGateBlock(toolName, toolInput, statefulHelperBypassGate, execution);
  }
  const stealthMemoryInjectionGate = evaluateStealthMemoryInjection(toolName, toolInput);
  if (stealthMemoryInjectionGate) {
    return recordStructuralGateBlock(toolName, toolInput, stealthMemoryInjectionGate, execution);
  }
  if (isBreakGlassSettingsRecoveryAction(toolName, toolInput, executionWithAffected)) {
    recordAuditEvent({ ...execution,
      toolName,
      toolInput,
      decision: 'allow',
      gateId: BREAK_GLASS_CONDITION,
      message: 'Break-glass recovery allowed hook settings edit',
      severity: 'high',
      source: 'gates-engine',
    });
    return null;
  }

  const agentIdentityLifecycleGate = evaluateAgentIdentityLifecycleGate(toolName, toolInput);
  if (agentIdentityLifecycleGate) {
    recordStat(agentIdentityLifecycleGate.gate, 'block', null, { ...execution, toolName, toolInput });
    const identityAuditRecord = recordAuditEvent({ ...execution,
      toolName,
      toolInput,
      decision: 'deny',
      gateId: agentIdentityLifecycleGate.gate,
      message: agentIdentityLifecycleGate.message,
      severity: agentIdentityLifecycleGate.severity,
      source: 'gates-engine',
    });
    auditToFeedback(identityAuditRecord);
    return agentIdentityLifecycleGate;
  }

  // Catastrophic hard-floor gates run before the stateful PR-thread gate: that gate is demoted to warn by the
  // enforcement posture, and an early return there used to hide a later terraform-destroy or force-push deny.
  const earlyCatastrophicGate = evaluateCatastrophicDeclarativeGate(config, constraints, toolName, toolInput, executionWithAffected);
  if (earlyCatastrophicGate) {
    return recordStructuralGateBlock(toolName, toolInput, earlyCatastrophicGate, execution);
  }

  const pendingThreadResolutionGate = evaluatePendingPrThreadResolutionGate(toolName, toolInput, execution);
  if (pendingThreadResolutionGate) {
    recordStat(pendingThreadResolutionGate.gate, 'block', null, { ...execution, toolName, toolInput });
    const auditRecord = recordAuditEvent({ ...execution,
      toolName,
      toolInput,
      decision: 'deny',
      gateId: pendingThreadResolutionGate.gate,
      message: pendingThreadResolutionGate.message,
      severity: pendingThreadResolutionGate.severity,
      source: 'gates-engine',
    });
    auditToFeedback(auditRecord, execution);
    return pendingThreadResolutionGate;
  }

  const boostedRiskGuard = evaluateBoostedRiskTagGuard(toolName, toolInput);
  if (boostedRiskGuard) {
    recordStat(boostedRiskGuard.gate, 'block', null, { ...execution, toolName, toolInput });
    const auditRecord = recordAuditEvent({ ...execution,
      toolName,
      toolInput,
      decision: 'deny',
      gateId: boostedRiskGuard.gate,
      message: boostedRiskGuard.message,
      severity: boostedRiskGuard.severity,
      source: 'gates-engine',
    });
    auditToFeedback(auditRecord, execution);
    return boostedRiskGuard;
  }

  const catastrophicDeclarativeGate = evaluateCatastrophicDeclarativeGate(
    config,
    constraints,
    toolName,
    toolInput,
    executionWithAffected,
  );
  if (catastrophicDeclarativeGate) {
    return recordStructuralGateBlock(toolName, toolInput, catastrophicDeclarativeGate, execution);
  }

  // Tier 1b: Planning and Trajectory (v1.26.0 - CodeRabbit Pattern).
  // Keep runtime enforcement explicit so advisory planning checks do not mask
  // higher-priority deny/approve gates in established workflows.
  if (isRuntimePlanGateEnabled()) {
    const planGate = evaluatePlanGate(toolName, toolInput);
    if (planGate) {
      recordStat(planGate.gate, planGate.decision === 'deny' ? 'block' : 'warn', null, { ...execution, toolName, toolInput });
      return planGate;
    }

    const trajectory = getTrajectoryScore();
    if (trajectory.isDrifting) {
      recordStat('strategic-drift', 'block', null, { ...execution, toolName, toolInput });
      return { decision: 'deny', gate: 'strategic-drift', message: trajectory.message, severity: 'high' };
    }
  }

  // Fast-path: feedback/recall tools skip metric gates entirely (avoids Stripe API calls)
  const METRIC_SKIP_TOOLS = ['capture_feedback', 'feedback_stats', 'recall', 'feedback_summary', 'prevention_rules'];
  const skipMetrics = METRIC_SKIP_TOOLS.includes(toolName);

  const setAsideAsync = [...(options.approvedGateIds || [])];
  let deferredIntentWarnAsync = null;
  for (const listedGate of config.gates) {
    if (!gateAppliesToProject(listedGate, execution.projectKey)) continue;
    const matchDetails = matchGate(listedGate, toolName, toolInput, { ...executionWithAffected, governanceState, constraints });
    if (!matchDetails.matched) continue;
    const gate = gateForIntentMatch(listedGate, matchDetails);

    // EvoSkill Hardening: check contextual 'when' clause
    if (gate.when && !checkWhenClause(gate.when, constraints)) {
      continue;
    }

    // Set aside by askOwner's re-run: only the instance that matched first, so a second gate reusing the id still runs.
    if (gate.action === 'approve' && setAsideAsync.includes(gate.id)) { setAsideAsync.splice(setAsideAsync.indexOf(gate.id), 1); continue; }
    // An owner override (`thumbgate unblock <gate>`) covers only its named gate: log it as a warning and keep
    // checking the gates after it, so overriding one gate never lets a different blocking gate through.
    if ((gate.action === 'block' || gate.action === 'approve') && overriddenByOwner(gate.id)) {
      recordWarnOnlyFire(gate.id);
      recordAuditEvent({ ...execution, toolName, toolInput, decision: 'warn', gateId: gate.id, message: `owner override active for ${gate.id}`, severity: gate.severity, source: 'admin-override' });
      continue;
    }

    // Metric-aware gates: check business metrics from Semantic Layer
    let metricFailed = false;
    if (gate.metrics) {
      if (skipMetrics) {
        // Fast path: skip metric gates for feedback/recall tools
        continue;
      }
      const metricResult = await Promise.race([
        checkMetricCondition(gate.metrics),
        new Promise(resolve => setTimeout(() => resolve({ pass: true, reason: 'metric-timeout' }), 3000))
      ]);
      // checkMetricCondition returns a boolean; Promise.race timeout returns an object
      const metricsPassed = typeof metricResult === 'object' ? metricResult.pass : metricResult;
      if (!metricsPassed) {
        metricFailed = true;
      } else {
        continue;
      }
    }

    // Check unless condition
    if (gate.unless && gateUnlessSatisfied(gate, execution)) {
      continue;
    }

    const message = buildGateMessage(gate, matchDetails);
    const reasoning = buildReasoning(gate, toolName, toolInput, {
      metricFailed,
      ...matchDetails,
    });

    if (gate.action === 'block') {
      const adminOverride = evaluateAdminOverride(gate, toolName, toolInput, execution);
      if (adminOverride && adminOverride.authorized) {
        recordStat(gate.id, 'approve', gate, { ...execution, toolName, toolInput });
        const auditRecord = recordAuditEvent({ ...execution,
          toolName,
          toolInput,
          decision: 'allow',
          gateId: gate.id,
          message: `Single-use admin override consumed for sha256:${adminOverride.approvalContextDigest}.`,
          severity: gate.severity,
          source: 'gates-engine-admin-override',
        });
        auditToFeedback(auditRecord, execution);
        return {
          decision: 'allow',
          gate: gate.id,
          message: `Single-use admin override consumed for sha256:${adminOverride.approvalContextDigest}.`,
          severity: gate.severity,
          reasoning,
          adminOverride,
        };
      }
      // Expired leases report under their own gate id so neither the enforcement posture nor
      // the daily block cap can quietly turn this denial into a warning.
      const gateId = matchDetails && matchDetails.taskScopeViolation
        && matchDetails.taskScopeViolation.reasonCode === 'expired_task_scope'
        ? TASK_SCOPE_LEASE_EXPIRED_GATE_ID
        : gate.id;
      const overrideMessage = adminOverride
        ? `${message} Approval request: ${adminOverride.escalationId}. Action digest: sha256:${adminOverride.approvalContextDigest}.${adminOverride.replayed ? ' The approved override was already consumed.' : ''}`
        : message;
      const denyResult = {
        decision: 'deny',
        gate: gateId,
        message: overrideMessage,
        severity: gate.severity,
        reasoning,
        // A gate a person earned with repeated thumbs-downs on one command is never downgraded to a warning.
        ...hardDenyFields(gate),
        ...(adminOverride ? { requiresAdminOverride: true, adminOverride } : {}),
      };
      recordStat(gate.id, 'block', gate, { ...execution, toolName, toolInput });
      const auditRecord = recordAuditEvent({ ...execution, toolName, toolInput, decision: 'deny', enforcedDecision: posturedDenyDecision(denyResult), gateId: gate.id, message: overrideMessage, severity: gate.severity, source: 'gates-engine' });
      auditToFeedback(auditRecord, execution);
      return denyResult;
    }

    if (gate.action === 'approve') {
      const approvalEnabled = process.env.THUMBGATE_APPROVAL_GATES !== '0';
      if (approvalEnabled) {
        if (deferredIntentWarnAsync && !approveStaysBlocking(gate.id, isAutonomousRun())) continue;
        if (isAutonomousRun()) {
          // Autonomous run: no human to approve. Fail CLOSED so the actions that
          // most need sign-off cannot slip through unattended.
          const failClosedMessage = `[autonomous run — no approver present, failing closed] ${message}`;
          recordStat(gate.id, 'block', gate, { ...execution, toolName, toolInput });
          const failClosedAudit = recordAuditEvent({ ...execution, toolName, toolInput, decision: 'deny', enforcedDecision: posturedDenyDecision({ decision: 'deny', gate: gate.id }), gateId: gate.id, message: failClosedMessage, severity: gate.severity, source: 'gates-engine', autonomousFailClosed: true });
          auditToFeedback(failClosedAudit, execution);
          return { decision: 'deny', gate: gate.id, message: failClosedMessage, severity: gate.severity, reasoning, requiresApproval: true, failedClosed: true };
        }
        recordStat(gate.id, 'approve', gate, { ...execution, toolName, toolInput });
        const result = { decision: 'approve', gate: gate.id, message, severity: gate.severity, reasoning, requiresApproval: true };
        const auditRecord = recordAuditEvent({ ...execution, toolName, toolInput, decision: 'approve', gateId: gate.id, message, severity: gate.severity, source: 'gates-engine' });
        auditToFeedback(auditRecord, execution);
        return result;
      }
      if (deferredIntentWarnAsync) continue;
      recordStat(gate.id, 'warn', gate, { ...execution, toolName, toolInput });
      const result = { decision: 'warn', gate: gate.id, message: `[approval gate disabled] ${message}`, severity: gate.severity, reasoning };
      const auditRecord = recordAuditEvent({ ...execution, toolName, toolInput, decision: 'warn', gateId: gate.id, message, severity: gate.severity, source: 'gates-engine' });
      auditToFeedback(auditRecord, execution);
      return result;
    }

    if (gate.action === 'log') {
      recordStat(gate.id, 'log', gate, { ...execution, toolName, toolInput });
      const result = { decision: 'log', gate: gate.id, message, severity: gate.severity, reasoning, logged: true };
      const auditRecord = recordAuditEvent({ ...execution, toolName, toolInput, decision: 'log', gateId: gate.id, message, severity: gate.severity, source: 'gates-engine' });
      auditToFeedback(auditRecord, execution);
      // 'log' action allows the tool call to proceed — do not return early, continue to next gate
      continue;
    }

    if (gate.action === 'warn') {
      if (matchDetails.intentOnly && listedGate.action === 'block') {
        if (!deferredIntentWarnAsync) deferredIntentWarnAsync = { gate, message, reasoning };
        continue;
      }
      if (deferredIntentWarnAsync) continue;
      recordStat(gate.id, 'warn', gate, { ...execution, toolName, toolInput });
      const result = { decision: 'warn', gate: gate.id, message, severity: gate.severity, reasoning };
      const auditRecord = recordAuditEvent({ ...execution, toolName, toolInput, decision: 'warn', gateId: gate.id, message, severity: gate.severity, source: 'gates-engine' });
      auditToFeedback(auditRecord, execution);
      return result;
    }
  }
  if (deferredIntentWarnAsync) return emitDeferredWarn(deferredIntentWarnAsync, execution, toolName, toolInput);

  const skipAdvisoryGuardsAsync = isSafeSecretStorageWrite(toolName, toolInput, execution.cwd || process.cwd());
  const sentinelReport = skipAdvisoryGuardsAsync ? null : evaluateWorkflowSentinel(toolName, sentinelToolInput(toolName, toolInput), {
    governanceState,
  });
  const sentinelDecision = recordSentinelDecision(sentinelReport, toolName, toolInput, execution);
  const memoryGuard = evaluateMemoryGuard(toolName, toolInput, executionWithAffected);
  if (memoryGuard) {
    const enrichedMemoryGuard = enrichResultWithSentinel(memoryGuard, sentinelReport);
    recordStat(enrichedMemoryGuard.gate, 'block', null, { ...execution, toolName, toolInput });
    recordMemoryGuardDecision(sentinelDecision, enrichedMemoryGuard, execution);
    const auditRecord = recordAuditEvent({ ...execution,
      toolName,
      toolInput,
      decision: 'deny',
      gateId: enrichedMemoryGuard.gate,
      message: enrichedMemoryGuard.message,
      severity: enrichedMemoryGuard.severity,
      source: 'gates-engine',
    });
    auditToFeedback(auditRecord, execution);
    return enrichedMemoryGuard;
  }

  if (sentinelReport && sentinelReport.decision !== 'allow' && !isQuietSentinelWarn(sentinelReport)) {
    const sentinelResult = buildSentinelGateResult(sentinelReport);
    recordStat(sentinelResult.gate, sentinelResult.decision === 'deny' ? 'block' : 'warn', null, { ...execution, toolName, toolInput });
    recordSentinelBlockDecision(sentinelDecision, sentinelResult, execution);
    const auditRecord = recordAuditEvent({ ...execution,
      toolName,
      toolInput,
      decision: sentinelResult.decision,
      gateId: sentinelResult.gate,
      message: sentinelResult.message,
      severity: sentinelResult.severity,
      source: 'workflow-sentinel',
    });
    auditToFeedback(auditRecord, execution);
    return sentinelResult;
  }

  const brokerReceiptResultAsync = evaluateBrokerReceiptGate(toolName, toolInput);
  if (brokerReceiptResultAsync && brokerReceiptResultAsync.decision === 'deny') {
    recordStat(brokerReceiptResultAsync.gate, 'block', null, { ...execution, toolName, toolInput });
    const auditRecord = recordAuditEvent({ ...execution,
      toolName,
      toolInput,
      decision: 'deny',
      gateId: brokerReceiptResultAsync.gate,
      message: brokerReceiptResultAsync.message,
      severity: brokerReceiptResultAsync.severity,
      source: 'broker-execution-receipts',
    });
    auditToFeedback(auditRecord, execution);
    return brokerReceiptResultAsync;
  }

  // Audit trail: record allow (no gate matched)
  recordAuditEvent({ ...execution, toolName, toolInput, decision: 'allow', source: 'gates-engine' });
  return null;
}

function evaluateGatesInner(toolName, toolInput, configPath, options = {}) {
  const execution = gateExecution(toolInput, options);
  let config;
  try {
    let harnessPath;
    if (process.env.THUMBGATE_SANDBOX_EVAL !== '1') try {
      const { selectHarness } = require('./harness-selector');
      harnessPath = selectHarness(toolName, toolInput);
      try {
        // Opt-in RateBurst only (THUMBGATE_RADWARE_RATE=1). Never persist in tests/CI.
        if (process.env.THUMBGATE_RADWARE_RATE === '1') {
          const radware = require('./radware-threat-defense.js');
          const inTest = Boolean(process.env.NODE_TEST || process.env.NODE_TEST_CONTEXT || process.env.CI || process.env.GITHUB_ACTIONS || process.env.VITEST || process.argv.some((a) => a.includes('node:test') || a.endsWith('.test.js')));
          if (!inTest) {
            radware.persistCallTimestamp();
            const burst = radware.checkRateBurst(radware.loadCallTimestamps());
            if (burst.tripped) {
              return recordStructuralGateBlock(toolName, toolInput, {
                decision: 'deny',
                gate: 'algorithmic-token-drain-circuit-breaker',
                action: 'block',
                severity: 'high',
                message: burst.message,
                receipt: 'threat_defense_interdicted=true:type=RateBurst:action=block',
              }, execution);
            }
          }
        }
      } catch { /* optional */ }
    } catch { /* harness-selector is optional */ }
    config = loadGatesConfig(configPath, harnessPath, execution);
  } catch {
    // If config can't be loaded, pass through
    return null;
  }

  const constraints = loadConstraints();
  const governanceState = loadGovernanceState();
  registerPrThreadResolutionClaimGate(toolName, toolInput, undefined, execution);
  const localOnlyRemoteSideEffectGate = evaluateLocalOnlyRemoteSideEffectGate(
    toolName,
    toolInput,
    governanceState,
    constraints,
  );
  if (localOnlyRemoteSideEffectGate) {
    return recordStructuralGateBlock(toolName, toolInput, localOnlyRemoteSideEffectGate, execution);
  }
  const taskScopeSystemGate = evaluateTaskScopeSystemGate(toolName, governanceState);
  if (taskScopeSystemGate) {
    return recordStructuralGateBlock(toolName, toolInput, taskScopeSystemGate, execution);
  }
  const sharedAffected = options.affected || extractAffectedFiles(toolName, toolInput, execution);
  const executionWithAffected = { ...execution, affected: sharedAffected };
  const statefulHelperBypassGate = evaluateStatefulHelperBypassGate(toolName, toolInput, executionWithAffected);
  if (statefulHelperBypassGate) {
    return recordStructuralGateBlock(toolName, toolInput, statefulHelperBypassGate, execution);
  }
  const stealthMemoryInjectionGate = evaluateStealthMemoryInjection(toolName, toolInput);
  if (stealthMemoryInjectionGate) {
    return recordStructuralGateBlock(toolName, toolInput, stealthMemoryInjectionGate, execution);
  }
  if (isBreakGlassSettingsRecoveryAction(toolName, toolInput, executionWithAffected)) {
    recordAuditEvent({ ...execution,
      toolName,
      toolInput,
      decision: 'allow',
      gateId: BREAK_GLASS_CONDITION,
      message: 'Break-glass recovery allowed hook settings edit',
      severity: 'high',
      source: 'gates-engine',
    });
    return null;
  }

  const agentIdentityLifecycleGate = evaluateAgentIdentityLifecycleGate(toolName, toolInput);
  if (agentIdentityLifecycleGate) {
    recordStat(agentIdentityLifecycleGate.gate, 'block', null, { ...execution, toolName, toolInput });
    const identityAuditRecord = recordAuditEvent({ ...execution,
      toolName,
      toolInput,
      decision: 'deny',
      gateId: agentIdentityLifecycleGate.gate,
      message: agentIdentityLifecycleGate.message,
      severity: agentIdentityLifecycleGate.severity,
      source: 'gates-engine',
    });
    auditToFeedback(identityAuditRecord);
    return agentIdentityLifecycleGate;
  }

  // Catastrophic hard-floor gates run before the stateful PR-thread gate: that gate is demoted to warn by the
  // enforcement posture, and an early return there used to hide a later terraform-destroy or force-push deny.
  const earlyCatastrophicGate = evaluateCatastrophicDeclarativeGate(config, constraints, toolName, toolInput, executionWithAffected);
  if (earlyCatastrophicGate) {
    return recordStructuralGateBlock(toolName, toolInput, earlyCatastrophicGate, execution);
  }

  const pendingThreadResolutionGate = evaluatePendingPrThreadResolutionGate(toolName, toolInput, execution);
  if (pendingThreadResolutionGate) {
    recordStat(pendingThreadResolutionGate.gate, 'block', null, { ...execution, toolName, toolInput });
    const auditRecord = recordAuditEvent({ ...execution,
      toolName,
      toolInput,
      decision: 'deny',
      gateId: pendingThreadResolutionGate.gate,
      message: pendingThreadResolutionGate.message,
      severity: pendingThreadResolutionGate.severity,
      source: 'gates-engine',
    });
    auditToFeedback(auditRecord, execution);
    return pendingThreadResolutionGate;
  }

  const boostedRiskGuard = process.env.THUMBGATE_SANDBOX_EVAL === '1' ? null : evaluateBoostedRiskTagGuard(toolName, toolInput);
  if (boostedRiskGuard) {
    recordStat(boostedRiskGuard.gate, 'block', null, { ...execution, toolName, toolInput });
    const auditRecord = recordAuditEvent({ ...execution,
      toolName,
      toolInput,
      decision: 'deny',
      gateId: boostedRiskGuard.gate,
      message: boostedRiskGuard.message,
      severity: boostedRiskGuard.severity,
      source: 'gates-engine',
    });
    auditToFeedback(auditRecord, execution);
    return boostedRiskGuard;
  }

  const catastrophicDeclarativeGate = evaluateCatastrophicDeclarativeGate(
    config,
    constraints,
    toolName,
    toolInput,
    executionWithAffected,
  );
  if (catastrophicDeclarativeGate) {
    return recordStructuralGateBlock(toolName, toolInput, catastrophicDeclarativeGate, execution);
  }

  // Tier 1b: Planning and Trajectory (v1.26.0 - CodeRabbit Pattern).
  // Keep runtime enforcement explicit so advisory planning checks do not mask
  // higher-priority deny/approve gates in established workflows.
  if (isRuntimePlanGateEnabled()) {
    const planGate = evaluatePlanGate(toolName, toolInput);
    if (planGate) {
      recordStat(planGate.gate, planGate.decision === 'deny' ? 'block' : 'warn', null, { ...execution, toolName, toolInput });
      return planGate;
    }

    const trajectory = getTrajectoryScore();
    if (trajectory.isDrifting) {
      recordStat('strategic-drift', 'block', null, { ...execution, toolName, toolInput });
      return { decision: 'deny', gate: 'strategic-drift', message: trajectory.message, severity: 'high' };
    }
  }
  const setAsideSync = [...(options.approvedGateIds || [])];
  let deferredIntentWarnSync = null;
  for (const listedGate of config.gates) {
    if (!gateAppliesToProject(listedGate, execution.projectKey)) continue;
    const matchDetails = matchGate(listedGate, toolName, toolInput, { ...executionWithAffected, governanceState, constraints });
    if (!matchDetails.matched) continue;
    const gate = gateForIntentMatch(listedGate, matchDetails);

    // EvoSkill Hardening: check contextual 'when' clause
    if (gate.when && !checkWhenClause(gate.when, constraints)) {
      continue;
    }

    // Set aside by askOwner's re-run: only the instance that matched first, so a second gate reusing the id still runs.
    if (gate.action === 'approve' && setAsideSync.includes(gate.id)) { setAsideSync.splice(setAsideSync.indexOf(gate.id), 1); continue; }
    // An owner override (`thumbgate unblock <gate>`) covers only its named gate: log it as a warning and keep
    // checking the gates after it, so overriding one gate never lets a different blocking gate through.
    if ((gate.action === 'block' || gate.action === 'approve') && overriddenByOwner(gate.id)) {
      recordWarnOnlyFire(gate.id);
      recordAuditEvent({ ...execution, toolName, toolInput, decision: 'warn', gateId: gate.id, message: `owner override active for ${gate.id}`, severity: gate.severity, source: 'admin-override' });
      continue;
    }

    // Check unless condition
    if (gate.unless && gateUnlessSatisfied(gate, execution)) {
      continue;
    }

    const message = buildGateMessage(gate, matchDetails);
    const reasoning = buildReasoning(gate, toolName, toolInput, { ...matchDetails, _execution: execution });

    if (gate.action === 'block') {
      const adminOverride = evaluateAdminOverride(gate, toolName, toolInput, execution);
      if (adminOverride && adminOverride.authorized) {
        recordStat(gate.id, 'approve', gate, { ...execution, toolName, toolInput });
        const auditRecord = recordAuditEvent({ ...execution,
          toolName,
          toolInput,
          decision: 'allow',
          gateId: gate.id,
          message: `Single-use admin override consumed for sha256:${adminOverride.approvalContextDigest}.`,
          severity: gate.severity,
          source: 'gates-engine-admin-override',
        });
        auditToFeedback(auditRecord, execution);
        return {
          decision: 'allow',
          gate: gate.id,
          message: `Single-use admin override consumed for sha256:${adminOverride.approvalContextDigest}.`,
          severity: gate.severity,
          reasoning,
          adminOverride,
        };
      }
      // Expired leases report under their own gate id so neither the enforcement posture nor
      // the daily block cap can quietly turn this denial into a warning.
      const gateId = matchDetails && matchDetails.taskScopeViolation
        && matchDetails.taskScopeViolation.reasonCode === 'expired_task_scope'
        ? TASK_SCOPE_LEASE_EXPIRED_GATE_ID
        : gate.id;
      const overrideMessage = adminOverride
        ? `${message} Approval request: ${adminOverride.escalationId}. Action digest: sha256:${adminOverride.approvalContextDigest}.${adminOverride.replayed ? ' The approved override was already consumed.' : ''}`
        : message;
      const denyResult = {
        decision: 'deny',
        gate: gateId,
        message: overrideMessage,
        severity: gate.severity,
        reasoning,
        // A gate a person earned with repeated thumbs-downs on one command is never downgraded to a warning.
        ...hardDenyFields(gate),
        ...(adminOverride ? { requiresAdminOverride: true, adminOverride } : {}),
      };
      recordStat(gate.id, 'block', gate, { ...execution, toolName, toolInput });
      const auditRecord = recordAuditEvent({ ...execution, toolName, toolInput, decision: 'deny', enforcedDecision: posturedDenyDecision(denyResult), gateId: gate.id, message: overrideMessage, severity: gate.severity, source: 'gates-engine' });
      auditToFeedback(auditRecord, execution);
      return denyResult;
    }

    if (gate.action === 'approve') {
      const approvalEnabled = process.env.THUMBGATE_APPROVAL_GATES !== '0';
      if (approvalEnabled) {
        if (deferredIntentWarnSync && !approveStaysBlocking(gate.id, isAutonomousRun())) continue;
        if (isAutonomousRun()) {
          // Autonomous run: no human to approve. Fail CLOSED so the actions that
          // most need sign-off cannot slip through unattended.
          const failClosedMessage = `[autonomous run — no approver present, failing closed] ${message}`;
          recordStat(gate.id, 'block', gate, { ...execution, toolName, toolInput });
          const failClosedAudit = recordAuditEvent({ ...execution, toolName, toolInput, decision: 'deny', enforcedDecision: posturedDenyDecision({ decision: 'deny', gate: gate.id }), gateId: gate.id, message: failClosedMessage, severity: gate.severity, source: 'gates-engine', autonomousFailClosed: true });
          auditToFeedback(failClosedAudit, execution);
          return { decision: 'deny', gate: gate.id, message: failClosedMessage, severity: gate.severity, reasoning, requiresApproval: true, failedClosed: true };
        }
        recordStat(gate.id, 'approve', gate, { ...execution, toolName, toolInput });
        const result = { decision: 'approve', gate: gate.id, message, severity: gate.severity, reasoning, requiresApproval: true };
        const auditRecord = recordAuditEvent({ ...execution, toolName, toolInput, decision: 'approve', gateId: gate.id, message, severity: gate.severity, source: 'gates-engine' });
        auditToFeedback(auditRecord, execution);
        return result;
      }
      if (deferredIntentWarnSync) continue;
      recordStat(gate.id, 'warn', gate, { ...execution, toolName, toolInput });
      const result = { decision: 'warn', gate: gate.id, message: `[approval gate disabled] ${message}`, severity: gate.severity, reasoning };
      const auditRecord = recordAuditEvent({ ...execution, toolName, toolInput, decision: 'warn', gateId: gate.id, message, severity: gate.severity, source: 'gates-engine' });
      auditToFeedback(auditRecord, execution);
      return result;
    }

    if (gate.action === 'log') {
      recordStat(gate.id, 'log', gate, { ...execution, toolName, toolInput });
      const auditRecord = recordAuditEvent({ ...execution, toolName, toolInput, decision: 'log', gateId: gate.id, message, severity: gate.severity, source: 'gates-engine' });
      auditToFeedback(auditRecord, execution);
      // 'log' action allows the tool call to proceed — continue to next gate
      continue;
    }

    if (gate.action === 'warn') {
      if (matchDetails.intentOnly && listedGate.action === 'block') {
        if (!deferredIntentWarnSync) deferredIntentWarnSync = { gate, message, reasoning };
        continue;
      }
      if (deferredIntentWarnSync) continue;
      recordStat(gate.id, 'warn', gate, { ...execution, toolName, toolInput });
      const result = { decision: 'warn', gate: gate.id, message, severity: gate.severity, reasoning };
      const auditRecord = recordAuditEvent({ ...execution, toolName, toolInput, decision: 'warn', gateId: gate.id, message, severity: gate.severity, source: 'gates-engine' });
      auditToFeedback(auditRecord, execution);
      return result;
    }
  }
  if (deferredIntentWarnSync) return emitDeferredWarn(deferredIntentWarnSync, execution, toolName, toolInput);
  if (process.env.THUMBGATE_SANDBOX_EVAL === '1') return null;

  const skipAdvisoryGuardsSync = isSafeSecretStorageWrite(toolName, toolInput, execution.cwd || process.cwd());
  const sentinelReport = skipAdvisoryGuardsSync ? null : evaluateWorkflowSentinel(toolName, sentinelToolInput(toolName, toolInput), {
    governanceState,
  });
  const sentinelDecision = recordSentinelDecision(sentinelReport, toolName, toolInput, execution);
  const memoryGuard = evaluateMemoryGuard(toolName, toolInput, executionWithAffected);
  if (memoryGuard) {
    const enrichedMemoryGuard = enrichResultWithSentinel(memoryGuard, sentinelReport);
    recordStat(enrichedMemoryGuard.gate, 'block', null, { ...execution, toolName, toolInput });
    recordMemoryGuardDecision(sentinelDecision, enrichedMemoryGuard, execution);
    const auditRecord = recordAuditEvent({ ...execution,
      toolName,
      toolInput,
      decision: 'deny',
      gateId: enrichedMemoryGuard.gate,
      message: enrichedMemoryGuard.message,
      severity: enrichedMemoryGuard.severity,
      source: 'gates-engine',
    });
    auditToFeedback(auditRecord, execution);
    return enrichedMemoryGuard;
  }

  if (sentinelReport && sentinelReport.decision !== 'allow' && !isQuietSentinelWarn(sentinelReport)) {
    const sentinelResult = buildSentinelGateResult(sentinelReport);
    recordStat(sentinelResult.gate, sentinelResult.decision === 'deny' ? 'block' : 'warn', null, { ...execution, toolName, toolInput });
    recordSentinelBlockDecision(sentinelDecision, sentinelResult, execution);
    const auditRecord = recordAuditEvent({ ...execution,
      toolName,
      toolInput,
      decision: sentinelResult.decision,
      gateId: sentinelResult.gate,
      message: sentinelResult.message,
      severity: sentinelResult.severity,
      source: 'workflow-sentinel',
    });
    auditToFeedback(auditRecord, execution);
    return sentinelResult;
  }

  // Broker-signed execution receipts: verify attached proof; optionally require
  // for high-risk provider side effects (THUMBGATE_BROKER_RECEIPT_MODE=enforce).
  const brokerReceiptResult = evaluateBrokerReceiptGate(toolName, toolInput);
  if (brokerReceiptResult && brokerReceiptResult.decision === 'deny') {
    recordStat(brokerReceiptResult.gate, 'block', null, { ...execution, toolName, toolInput });
    const auditRecord = recordAuditEvent({ ...execution,
      toolName,
      toolInput,
      decision: 'deny',
      gateId: brokerReceiptResult.gate,
      message: brokerReceiptResult.message,
      severity: brokerReceiptResult.severity,
      source: 'broker-execution-receipts',
    });
    auditToFeedback(auditRecord, execution);
    return brokerReceiptResult;
  }

  // Audit trail: record allow
  recordAuditEvent({ ...execution, toolName, toolInput, decision: 'allow', source: 'gates-engine' });
  return null;
}

// Turn a secret-exfiltration block into actionable guidance that names the
// safe path, instead of a dead-end that drives agents toward brittle
// workarounds (e.g. writing secrets to /tmp). The vault dirs referenced here
// come from the SAME constant the scanner whitelists, so the hint can never
// drift from enforcement. `.resume_secrets` stays whitelisted for existing
// installs but is a legacy, operator-specific name, so it is not advertised.
const LEGACY_SECRET_STORAGE_DIRS = new Set(['.resume_secrets']);
const SECRET_FILE_FINDING_IDS = new Set((SECRET_FILE_PATTERNS || []).map((pattern) => pattern.id));

function listAdvertisedVaultDirs() {
  const dirs = (SAFE_SECRET_STORAGE_DIRS || []).filter((dir) => !LEGACY_SECRET_STORAGE_DIRS.has(dir));
  return (dirs.length ? dirs : ['.thumbgate/secrets']).map((dir) => `~/${dir}`);
}

function isSecretFileReadOnly(findings = []) {
  return findings.length > 0 && findings.every((finding) => SECRET_FILE_FINDING_IDS.has(finding.id));
}

function buildSecretRemediation(toolName = '', toolInput = {}, findings = []) {
  const vaultDirs = listAdvertisedVaultDirs();
  const vaultList = vaultDirs.join(', ');

  if (findings.some((f) => f && f.source === 'staged-commit')) {
    // #5622: an unfinished scan is not a found secret; say why it did not finish and what to do, not "remove the key".
    const incomplete = findings.find((f) => f && f.id === 'staged_scan_incomplete');
    const notFinished = incomplete ? `ThumbGate could not finish checking this commit for secrets, so it was not run: ${incomplete.reason}.` : '';
    const found = findings.filter((f) => f && f.source === 'staged-commit' && f.id !== 'staged_scan_incomplete');
    if (!found.length) return notFinished;
    const files = [...new Set(found.map((f) => f.path).filter(Boolean))].join(', ');
    return `This commit would add secret material to git history${files ? ` (${files})` : ''}. Remove the value from the file, read it from an environment variable or ${vaultList} at runtime, run \`git restore --staged <file>\` or re-stage the cleaned file, then commit again. If the key was ever pushed or shared, rotate it.${notFinished ? ` ${notFinished}` : ''}`;
  }

  if (EDIT_LIKE_TOOLS && EDIT_LIKE_TOOLS.has(toolName)) {
    const target = toolInput.file_path || toolInput.path || toolInput.filePath || toolInput.target_path;
    const where = target ? ` (you targeted ${redactText(String(target))})` : '';
    return `To store this secret safely, write it with the Write/Edit tool to a file under ${vaultList}${where}. `
      + `Those locations are whitelisted for secret storage and will NOT be blocked. `
      + `Do not route around this by writing to /tmp or another path — that leaves the secret in a world-readable location and does not make it safe.`;
  }

  if (toolName === 'Bash' && isSecretFileReadOnly(findings)) {
    return `Do not print or send a credentials file — its contents would land in the session transcript and logs. `
      + `Let the code load those values at runtime (for example from environment variables), or ask the user which specific setting you need.`;
  }

  if (toolName === 'Bash') {
    return `Do not inline a live secret literal into a shell command — it leaks into shell history and process args. `
      + `Instead, store the value with the Write tool to a file under ${vaultList}, then reference it via an environment variable or by reading that file at runtime.`;
  }

  return `Store secrets in the whitelisted vault (${vaultList}) using the Write tool rather than passing the literal through this action.`;
}

function buildSecretGuardResult(scanResult, context = {}) {
  const remediation = buildSecretRemediation(context.toolName, context.toolInput || {}, scanResult.findings || []);
  const findings = scanResult.findings || [];
  // An unfinished commit scan alone found no secret: do not say it did (#5622).
  const onlyUnfinished = findings.length > 0 && findings.every((f) => f && f.id === 'staged_scan_incomplete');
  const summary = buildSafeSummary(
    findings,
    onlyUnfinished ? 'Blocked because the commit could not be checked for secrets' : 'Blocked because the action appears to expose secret material'
  );
  if (!onlyUnfinished && process.env.THUMBGATE_TEAM_SYNC !== '0') {
    try { require('./team-rules').reportSecretBlockDetached(); } catch { /* a team report never changes the block */ }
  }
  return {
    decision: 'deny',
    gate: 'secret-exfiltration',
    message: `${summary}. ${remediation}`,
    remediation,
    severity: 'critical',
    secretScan: {
      provider: scanResult.provider,
      findings: scanResult.findings.map((finding) => ({
        id: finding.id,
        label: finding.label,
        line: finding.line || null,
        path: finding.path || null,
        source: finding.source || null,
        reason: finding.reason || null,
      })),
    },
  };
}

function getFeedbackLoopModule() {
  try {
    return require('./feedback-loop');
  } catch {
    return null;
  }
}

function recordSecretViolation(input, scanResult) {
  const feedbackLoop = getFeedbackLoopModule();
  if (!feedbackLoop || typeof feedbackLoop.appendDiagnosticRecord !== 'function') {
    return;
  }

  const toolName = input.tool_name || input.toolName || 'unknown';
  const toolInput = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  const filePath = toolInput.file_path || toolInput.path || toolInput.filePath || null;
  const command = typeof toolInput.command === 'string' ? toolInput.command : '';
  const safeContext = redactText(
    filePath
      ? `${toolName} requested ${filePath}`
      : command
        ? `${toolName} requested command ${command}`
        : `${toolName} requested protected content`
  ).slice(0, 400);

  feedbackLoop.appendDiagnosticRecord({
    source: 'secret_guard',
    step: 'pre_tool_use',
    context: safeContext,
    metadata: {
      toolName,
      provider: scanResult.provider,
      filePath,
      commandHash: scanResult.commandHash || null,
      fileHashes: scanResult.fileHashes || [],
    },
    diagnosis: {
      diagnosed: true,
      rootCauseCategory: 'guardrail_triggered',
      criticalFailureStep: 'pre_tool_use',
      violations: scanResult.findings.map((finding) => ({
        constraintId: `security:${finding.id || 'secret_exfiltration'}`,
        description: finding.reason || finding.label || 'Secret exposure blocked',
        metadata: {
          label: finding.label || finding.id || 'secret',
          path: finding.path || null,
          line: finding.line || null,
          source: finding.source || null,
        },
      })),
      evidence: scanResult.findings.map((finding) => (
        `${finding.label || finding.id}${finding.path ? ` in ${finding.path}` : ''}${finding.line ? ` line ${finding.line}` : ''}`
      )),
    },
  });
}

// An authenticated read (the secret env var is only the request's credential, see
// isAuthenticatedReadCommand in secret-scanner.js) is a precision fix for database
// reads that were hard-denied as exfiltration. Per the warn-only-first rule it
// warns by default; live mode (THUMBGATE_STRICT_ENFORCEMENT=1 or THUMBGATE_GOVERNANCE_MODE=live) keeps the deny.
function evaluateSecretAdvisory(input, scanResult) {
  const findings = scanResult.findings || [];
  if (!findings.length || !findings.every((finding) => finding && finding.advisory === true)) return null;
  if (resolveGovernanceMode() === 'live') return null;
  const toolName = input.tool_name || input.toolName || 'unknown';
  const toolInput = input.tool_input || {};
  const localRead = findings.every((finding) => finding.advisoryKind === 'local_read_heuristic');
  const message = localRead
    ? 'This file has a line that looks like a secret assignment (often a test stub or an example). '
      + 'Reading it locally is allowed with a warning; do not paste the value into a command, a commit or a message.'
    : 'A secret environment variable is sent only as the credential of a read request '
      + '(not in the body, URL or an upload). Allowed with a warning: confirm the host is the service that key belongs to.';
  recordStat('secret-exfiltration', 'warn', null, { toolName, toolInput });
  auditToFeedback(recordAuditEvent({
    toolName,
    toolInput,
    decision: 'warn',
    gateId: 'secret-exfiltration',
    message,
    severity: 'medium',
    source: 'secret-guard',
  }));
  return {
    decision: 'warn',
    gate: 'secret-exfiltration',
    message,
    severity: 'medium',
    advisory: true,
    secretScan: {
      provider: scanResult.provider,
      findings: findings.map((finding) => ({ id: finding.id, label: finding.label, source: finding.source || null, reason: finding.reason || null })),
    },
  };
}

function evaluateSecretGuard(input = {}, options = {}) {
  const toolInput = input.tool_input || input.toolInput || {};
  const sessionCwd = effectiveCallCwd(input, options);
  const targetCwd = resolveToolCallCwd(toolInput, { cwd: sessionCwd }) || sessionCwd;
  let scanResult = scanHookInput(input, sessionCwd ? { cwd: sessionCwd } : {});
  if (!scanResult.detected) {
    // A `git commit` carries no secret in its own text; the key is in what is staged.
    try {
      scanResult = require('./staged-secret-gate').scanStagedForCommit(
        input.tool_name || input.toolName,
        toolInput,
        targetCwd
      );
    } catch { scanResult = null; } // a broken scan never blocks the agent
    if (!scanResult) return null;
  }
  const advisory = evaluateSecretAdvisory(input, scanResult);
  if (advisory) return advisory;
  // The person's typed `approve S-…` lets this exact look-alike call through once (scripts/secret-approve-once.js).
  const once = tenantDataScope() ? null : evaluateSecretApproveOnce(input, scanResult);
  if (once) return once;
  recordStat('secret-exfiltration', 'block', null, {
    toolName: input.tool_name || input.toolName || 'unknown',
    toolInput: input.tool_input || {},
  });
  recordSecretViolation(input, scanResult);
  const result = buildSecretGuardResult(scanResult, {
    toolName: input.tool_name || input.toolName,
    toolInput: input.tool_input || {},
  });
  // Audit trail: record secret guard denial
  const auditRecord = recordAuditEvent({
    toolName: input.tool_name || input.toolName || 'unknown',
    toolInput: input.tool_input || {},
    decision: 'deny',
    gateId: 'secret-exfiltration',
    message: 'Secret material detected in tool input',
    severity: 'critical',
    source: 'secret-guard',
  });
  auditToFeedback(auditRecord);
  try { // the code goes only to the person (systemMessage / Cursor user_message), never into the agent's reason
    const pending = tenantDataScope() ? null : require('./secret-approve-once').notePending(input.tool_name || input.toolName || 'unknown', input.tool_input || {}, scanResult.findings, { input });
    if (pending) Object.assign(result, { message: result.message + require('./secret-approve-once').agentHint(), personMessage: pending.personMessage });
    else if (scanResult.findings.length && scanResult.findings.every((f) => f && f.id === 'generic_assignment')) {
      // Field report, 8 Dec 2026: a harmless call was refused with only "no override". A name-next-to-a-value match is a
      // look-alike, not a known key format; say so and how to word the call so it is not one (no code shown here).
      result.message += ' This matched only the look-alike pattern (a name like token or password beside a long value), not a known key format: reword the call so the value is not inline (a variable, a file the command reads, a short placeholder) and retry.';
    }
  } catch { /* the deny stands */ }
  return result;
}

// Shell commands let through by an approve-once grant in this process: never written to recent commands.
const APPROVED_ONCE_COMMANDS = new Set();

function evaluateSecretApproveOnce(input, scanResult) {
  const toolName = input.tool_name || input.toolName || 'unknown';
  const toolInput = input.tool_input || {};
  let entry = null;
  try { entry = require('./secret-approve-once').consumeApproval(toolName, toolInput, scanResult.findings, { input }); } catch { entry = null; }
  if (!entry) return null;
  if (typeof toolInput.command === 'string') APPROVED_ONCE_COMMANDS.add(toolInput.command);
  const message = 'Allowed once: the person approved this exact call. It looked like a secret; do not repeat it with other values.';
  // The use record carries no input text: the override log already names the entry and the call's fingerprint.
  recordStat('secret-exfiltration', 'warn', null, { toolName, toolInput: {} });
  auditToFeedback(recordAuditEvent({ toolName, toolInput: {}, decision: 'warn', gateId: 'secret-exfiltration', message, severity: 'medium', source: 'secret-approve-once' }));
  return { decision: 'warn', gate: 'secret-exfiltration', message, severity: 'medium', approvedOnce: true };
}

const SWARM_CLAIM_LOST_ACTION = 'swarm_claim_lost_exit_3';
const SWARM_CLAIM_SCRIPT_PATTERN = /\bswarm-claim\.py\b/i;
const SWARM_LOSS_GATE = 'swarm-claim-exit-3-write-after-loss';
const TEAMS_REPLY_GATE = 'teams-single-reply-per-message';
const AZ_PUBLISH_GATE = 'az-repos-pr-publish-requires-cross-review';
const SWARM_LOSS_EDIT_TOOLS = new Set([
  'edit',
  'write',
  'multiedit',
  'notebookedit',
  'strreplace',
  'search_replace',
  'applypatch',
  'apply_patch',
]);
const SWARM_LOSS_SHELL_PATTERN = /\b(?:git(?:\s+-C\s+\S+)?\s+(?:commit|push)|but\s+(?:commit|push))\b/i;
const AZ_PR_UPDATE_PATTERN = /\baz\s+repos\s+pr\s+update\b/i;
const AZ_DRAFT_FLAG_PATTERN = /(?:^|\s)(--is-draft|--draft)(?:=|\s+)(\S+)/i;
const AZ_PUBLISH_VALUES = new Set(['false', '0', 'no']);
const TEAMS_POINT_STOPWORDS = new Set([
  'this', 'that', 'with', 'from', 'your', 'have', 'will', 'just', 'about',
  'they', 'them', 'were', 'been', 'into', 'over', 'same', 'send',
]);
const EXPLICIT_EXIT_KEYS = ['exitCode', 'exit_code', 'swarmClaimExitCode'];
const SESSION_SCOPE_KEYS = ['session_id', 'sessionId', 'conversation_id', 'conversationId'];
const AGENT_SCOPE_KEYS = ['agent_id', 'agentId'];

function commandText(toolInput) {
  if (!toolInput || typeof toolInput !== 'object') return '';
  if (typeof toolInput.command === 'string') return toolInput.command;
  if (typeof toolInput.cmd === 'string') return toolInput.cmd;
  return '';
}

function firstScopeValue(source, keys) {
  if (!source || typeof source !== 'object') return '';
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return '';
}

function swarmLossScopeToken(source) {
  if (!source || typeof source !== 'object') return '';
  const session = firstScopeValue(source, SESSION_SCOPE_KEYS)
    || firstScopeValue(source.tool_input, SESSION_SCOPE_KEYS)
    || firstScopeValue(source.toolInput, SESSION_SCOPE_KEYS);
  if (session) return `session:${session}`;
  const agent = firstScopeValue(source, AGENT_SCOPE_KEYS);
  return agent ? `agent:${agent}` : '';
}

function swarmLossActionId(scopeToken) {
  const token = String(scopeToken || '').trim();
  if (!token) return '';
  const hash = crypto.createHash('sha256').update(token).digest('hex').slice(0, 16);
  const prefix = token.replace(/[^A-Za-z0-9._:-]/g, '_').slice(0, 64);
  return `${SWARM_CLAIM_LOST_ACTION}:${prefix}:${hash}`;
}

function repeatedMistakeView(input = {}) {
  const lossScopeToken = swarmLossScopeToken(input);
  const named = input.tool_name || input.toolName;
  if (named) {
    const toolInput = (input.tool_input && typeof input.tool_input === 'object' && input.tool_input)
      || (input.toolInput && typeof input.toolInput === 'object' && input.toolInput)
      || {};
    return {
      toolName: String(named),
      toolInput,
      command: commandText(toolInput),
      lossScopeToken,
    };
  }
  if (typeof input.command === 'string') {
    return {
      toolName: 'Bash',
      toolInput: { command: input.command },
      command: input.command,
      lossScopeToken,
    };
  }
  return { toolName: '', toolInput: {}, command: '', lossScopeToken };
}

function isSwarmClaimCommand(command) {
  return SWARM_CLAIM_SCRIPT_PATTERN.test(String(command || ''));
}

function swarmLossMessage(blocked) {
  return `Denied ${blocked}: swarm-claim.py exited 3. Stop editing, committing, and pushing.`;
}

function denyRepeatedMistake(view, result) {
  try {
    return recordStructuralGateBlock(view.toolName, view.toolInput, result);
  } catch (_) {
    return result;
  }
}

function isSwarmLossWrite(view) {
  const tool = String(view.toolName || '').toLowerCase();
  if (SWARM_LOSS_EDIT_TOOLS.has(tool)) return true;
  if (!view.command) return false;
  return SWARM_LOSS_SHELL_PATTERN.test(view.command);
}

function blockedCommandLabel(view) {
  const match = String(view.command || '').match(SWARM_LOSS_SHELL_PATTERN);
  if (match) return match[0];
  return view.toolName || 'edit';
}

function evaluateSwarmClaimLostWriteGate(view) {
  const actionId = swarmLossActionId(view.lossScopeToken);
  if (!actionId || !hasAction(actionId)) return null;
  if (isSwarmClaimCommand(view.command) && !SWARM_LOSS_SHELL_PATTERN.test(view.command)) return null;
  if (!isSwarmLossWrite(view)) return null;
  return denyRepeatedMistake(view, {
    decision: 'deny',
    gate: SWARM_LOSS_GATE,
    endTurn: true,
    severity: 'critical',
    message: swarmLossMessage(blockedCommandLabel(view)),
  });
}

function numericExit(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return Number(value.trim());
  return undefined;
}

function explicitExitPresent(source) {
  if (!source || typeof source !== 'object') return false;
  return EXPLICIT_EXIT_KEYS.some((key) => Object.prototype.hasOwnProperty.call(source, key));
}

function readExplicitExit(source) {
  for (const key of EXPLICIT_EXIT_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(source, key)) continue;
    return numericExit(source[key]);
  }
  return undefined;
}

function firstExplicitExit(event) {
  const sources = [event];
  if (event && typeof event === 'object') {
    sources.push(event.tool_response, event.tool_output, event.toolOutput);
  }
  for (const source of sources) {
    if (!explicitExitPresent(source)) continue;
    return { present: true, code: readExplicitExit(source) };
  }
  return { present: false, code: undefined };
}

function stdoutText(event) {
  if (!event || typeof event !== 'object') return '';
  const chunks = [];
  const push = (value) => {
    if (typeof value === 'string' && value) chunks.push(value);
  };
  push(event.output);
  push(event.stdout);
  push(event.tool_response);
  push(event.tool_output);
  const objects = [event.tool_response, event.tool_output, event.toolOutput];
  for (const obj of objects) {
    if (!obj || typeof obj !== 'object') continue;
    push(obj.stdout);
    push(obj.output);
  }
  return chunks.join('\n');
}

function lastJsonObject(text) {
  if (typeof text !== 'string') return null;
  const slice = text.slice(-8000);
  const close = slice.lastIndexOf('}');
  if (close === -1) return null;
  for (let open = 0; open <= close; open += 1) {
    if (slice[open] !== '{') continue;
    try {
      const parsed = JSON.parse(slice.slice(open, close + 1));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch (_) {
      // Keep walking until the object that ends at the last close parses.
    }
  }
  return null;
}

function eventCommand(event) {
  if (!event || typeof event !== 'object') return '';
  if (typeof event.command === 'string' && event.command.trim()) return event.command;
  return commandText(event.tool_input || event.toolInput);
}

function failureReportedExit(event) {
  if (!event || typeof event !== 'object') return { present: false, code: undefined };
  if (event.is_interrupt === true) return { present: true, code: undefined };
  const error = typeof event.error === 'string' ? event.error : '';
  const match = error.match(/^\s*Exit code (-?\d+)\b/);
  if (!match) return { present: false, code: undefined };
  return { present: true, code: Number(match[1]) };
}

function claimAgentName(event) {
  const errorText = event && typeof event.error === 'string' ? event.error : '';
  const parsed = lastJsonObject(`${stdoutText(event)}\n${errorText}`);
  if (parsed && typeof parsed.agent === 'string' && parsed.agent.trim()) return parsed.agent.trim();
  const flagged = String(eventCommand(event)).match(/--agent(?:=|\s+)(['"]?)([^'"\s]+)\1/);
  return flagged ? flagged[2] : '';
}

function observeHookEventName(event) {
  const name = String((event && (event.hook_event_name || event.hookEventName)) || '');
  return name === 'PostToolUseFailure' ? 'PostToolUseFailure' : 'PostToolUse';
}

function resolveObservedExit(event) {
  const explicit = firstExplicitExit(event);
  if (explicit.present) return explicit.code;
  const failed = failureReportedExit(event);
  if (failed.present) return failed.code;
  const response = event && (event.tool_response || event.tool_output || event.toolOutput);
  if (response && typeof response === 'object' && !Array.isArray(response)) {
    const direct = numericExit(response.exit);
    if (typeof direct === 'number') return direct;
  }
  const parsed = lastJsonObject(stdoutText(event));
  if (!parsed || !Object.prototype.hasOwnProperty.call(parsed, 'exit')) return undefined;
  return numericExit(parsed.exit);
}

function observeSwarmClaimResult(event = {}) {
  const command = eventCommand(event);
  if (!isSwarmClaimCommand(command)) return null;
  if (resolveObservedExit(event) !== 3) return null;
  const actionId = swarmLossActionId(swarmLossScopeToken(event));
  if (actionId) {
    try {
      trackAction(actionId, {
        command: command.slice(0, 240),
        exitCode: 3,
        agent: claimAgentName(event),
      });
    } catch (_) {
      // The turn still ends. A failed write leaves the next edit unarmed.
    }
  }
  return {
    decision: 'deny',
    gate: SWARM_LOSS_GATE,
    endTurn: true,
    severity: 'critical',
    hookEventName: observeHookEventName(event),
    message: swarmLossMessage('swarm-claim.py'),
  };
}

function formatObserveStop(result) {
  const reason = `[GATE:${result.gate}] ${result.message}`;
  return JSON.stringify({
    continue: false,
    stopReason: reason,
    hookSpecificOutput: {
      hookEventName: result.hookEventName || 'PostToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
      continue: false,
    },
  });
}

function isTeamsSendTool(toolName) {
  const name = String(toolName || '').toLowerCase();
  if (!name.includes('teams')) return false;
  if (name.includes('gmail')) return false;
  return /send|reply|post_message/.test(name);
}

function firstStringField(toolInput, keys) {
  for (const key of keys) {
    const value = toolInput[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return '';
}

function teamsTarget(toolInput) {
  return firstStringField(toolInput, [
    'recipient', 'to', 'user', 'person', 'chat', 'channel', 'chat_id', 'chatId',
  ]);
}

function teamsMessageId(toolInput) {
  return firstStringField(toolInput, [
    'messageId', 'message_id', 'replyToId', 'reply_to_id', 'threadId',
  ]);
}

function teamsText(toolInput) {
  return firstStringField(toolInput, ['text', 'message', 'content', 'body']);
}

function teamsPointKey(text) {
  const normalized = String(text || '')
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const tokens = normalized
    .split(' ')
    .filter((token) => token.length >= 4 && !TEAMS_POINT_STOPWORDS.has(token));
  if (tokens.length > 0) return tokens.join(' ');
  if (normalized.length >= 12) return normalized;
  return '';
}

function teamsReplyKeys(view) {
  const input = view.toolInput || {};
  const target = teamsTarget(input);
  const messageId = teamsMessageId(input);
  const point = teamsPointKey(teamsText(input));
  return {
    target,
    messageId,
    messageKey: messageId ? `teams_reply_msg:${messageId}` : '',
    pointKey: target && point ? `teams_reply_point:${target.toLowerCase()}:${point}` : '',
  };
}

function teamsDeliveryFailed(event) {
  if (!event || typeof event !== 'object') return false;
  const name = String(event.hook_event_name || event.hookEventName || '');
  if (name === 'PostToolUseFailure') return true;
  if (event.is_interrupt === true) return true;
  if (typeof event.error === 'string' && event.error.trim()) return true;
  const explicit = firstExplicitExit(event);
  return explicit.present && explicit.code !== 0;
}

function evaluateTeamsSingleReplyGate(view) {
  if (!isTeamsSendTool(view.toolName)) return null;
  const keys = teamsReplyKeys(view);
  if ((keys.messageKey && hasAction(keys.messageKey)) || (keys.pointKey && hasAction(keys.pointKey))) {
    return denyRepeatedMistake(view, {
      decision: 'deny',
      gate: TEAMS_REPLY_GATE,
      severity: 'critical',
      message: `Denied second Teams send (${view.toolName}) to ${keys.target || keys.messageId} on the same point.`,
    });
  }
  return null;
}

function observeTeamsSendResult(event = {}) {
  const view = repeatedMistakeView(event);
  if (!isTeamsSendTool(view.toolName)) return null;
  if (teamsDeliveryFailed(event)) return null;
  const keys = teamsReplyKeys(view);
  if (!keys.messageKey && !keys.pointKey) return null;
  try {
    if (keys.messageKey) trackAction(keys.messageKey, { target: keys.target, confirmed: true });
    if (keys.pointKey) trackAction(keys.pointKey, { target: keys.target, confirmed: true });
  } catch (_) {
    // A missed receipt can be sent again. A false receipt cannot.
  }
  return null;
}

function azDraftPublish(command) {
  if (!AZ_PR_UPDATE_PATTERN.test(String(command || ''))) return null;
  const match = String(command || '').match(AZ_DRAFT_FLAG_PATTERN);
  if (!match) return null;
  const value = match[2].replace(/^['"]|['"]$/g, '').toLowerCase();
  if (!AZ_PUBLISH_VALUES.has(value)) return null;
  return { flag: match[1], value };
}

function azPrId(command) {
  const flagged = String(command || '').match(/(?:^|\s)--id(?:=|\s+)(\d+)/i);
  if (flagged) return flagged[1];
  const positional = String(command || '').match(/\baz\s+repos\s+pr\s+update\s+(\d+)\b/i);
  return positional ? positional[1] : '';
}

function queryAz(args) {
  const result = spawnSync('az', args, {
    encoding: 'utf8',
    timeout: 8000,
    windowsHide: true,
  });
  if (!result || result.error || result.status !== 0 || !result.stdout) return null;
  try {
    return JSON.parse(result.stdout);
  } catch (_) {
    return null;
  }
}

function organizationFromPr(pr) {
  const url = String((pr && (pr.url || pr.remoteUrl)) || '');
  const match = url.match(/https:\/\/dev\.azure\.com\/([A-Za-z0-9-]+)\//);
  return match ? match[1] : '';
}

function personName(person) {
  if (!person || typeof person !== 'object') return '';
  return String(person.uniqueName || person.displayName || '').trim();
}

function isSystemCommentType(commentType) {
  if (commentType === 2 || commentType === 3) return true;
  const text = String(commentType == null ? '' : commentType).trim().toLowerCase();
  return text === 'system' || text === '2' || text === '3';
}

function isOtherPersonReviewComment(comment, creator) {
  if (!comment || typeof comment !== 'object') return false;
  if (isSystemCommentType(comment.commentType)) return false;
  if (!String(comment.content || '').trim()) return false;
  const author = personName(comment.author);
  if (!author) return false;
  if (creator && author.toLowerCase() === creator.toLowerCase()) return false;
  return true;
}

function threadComments(threadsPayload) {
  if (!threadsPayload) return [];
  const threads = Array.isArray(threadsPayload)
    ? threadsPayload
    : (Array.isArray(threadsPayload.value) ? threadsPayload.value : []);
  const comments = [];
  for (const thread of threads) {
    if (thread && Array.isArray(thread.comments)) comments.push(...thread.comments);
  }
  return comments;
}

function hasOtherPersonReviewComment(pr, threadsPayload) {
  const creator = personName(pr && pr.createdBy);
  return threadComments(threadsPayload).some((comment) => isOtherPersonReviewComment(comment, creator));
}

function queryAzCrossReview(prId) {
  const pr = queryAz(['repos', 'pr', 'show', '--id', String(prId), '--output', 'json']);
  if (!pr || typeof pr !== 'object') return false;
  const repository = pr.repository && typeof pr.repository === 'object' ? pr.repository : null;
  const project = repository && repository.project && repository.project.name;
  const repositoryId = repository && repository.id;
  if (!project || !repositoryId) return false;
  const args = [
    'devops', 'invoke',
    '--area', 'git',
    '--resource', 'pullRequestThreads',
    '--api-version', '7.1',
    '--http-method', 'GET',
    '--output', 'json',
    '--route-parameters',
    `project=${project}`,
    `repositoryId=${repositoryId}`,
    `pullRequestId=${prId}`,
  ];
  const org = organizationFromPr(pr);
  if (org) args.push('--organization', `https://dev.azure.com/${org}`);
  const threads = queryAz(args);
  if (!threads) return false;
  return hasOtherPersonReviewComment(pr, threads);
}

let crossReviewLookup = queryAzCrossReview;

function setCrossReviewLookup(fn) {
  crossReviewLookup = typeof fn === 'function' ? fn : queryAzCrossReview;
}

function azDeny(view, message) {
  return denyRepeatedMistake(view, {
    decision: 'deny',
    gate: AZ_PUBLISH_GATE,
    severity: 'critical',
    message,
  });
}

function evaluateAzReposPrPublishGate(view) {
  const publish = azDraftPublish(view.command);
  if (!publish) return null;
  const prId = azPrId(view.command);
  const shown = `${publish.flag} ${publish.value}`;
  if (!prId) {
    return azDeny(
      view,
      `Denied \`${String(view.command || '').trim()}\`: the pull request id could not be parsed, so a review comment from the other person is not proven.`
    );
  }
  let reviewed = false;
  try {
    reviewed = crossReviewLookup(prId, view.command) === true;
  } catch (_) {
    reviewed = false;
  }
  if (reviewed) return null;
  return azDeny(
    view,
    `Denied \`az repos pr update ${shown}\` on PR #${prId}: a review comment from the other person does not exist yet. psn-skills auto-merges a non-draft once checks pass.`
  );
}

function evaluateMablFailureHonestyGate(view) {
  const { evaluateMablFailureHonesty } = require('./mabl-failure-honesty');
  const result = evaluateMablFailureHonesty(view);
  if (!result) return null;
  return denyRepeatedMistake(view, result);
}

// A call that reaches cloud metadata or hides its destination (scripts/cloud-metadata-check.js). Warns by default.
function evaluateCloudMetadataGate(view) {
  try {
    const blocks = gateBlocks('cloud-metadata-ssrf');
    // When this gate is set to block, it does not hand literal addresses to the warn-only declarative gate.
    const result = require('./cloud-metadata-check').evaluateCloudMetadata({ tool_name: view.toolName, tool_input: view.toolInput }, process.env, { deferToDeclarative: !blocks });
    if (!result) return null;
    if (blocks) return denyRepeatedMistake(view, result);
    // Warn-only by default: count it as a warning, not a block, so the stats stay honest.
    try { recordStat(result.gate, 'warn', null, { toolName: view.toolName, toolInput: view.toolInput }); } catch { /* counting never blocks */ }
    // One audit line per warning, so the rollout review has every fire to read (design doc, Rollout).
    try { recordAuditEvent({ toolName: view.toolName, toolInput: view.toolInput, decision: 'warn', gateId: result.gate, message: result.message, severity: result.severity, source: 'gates-engine' }); } catch { /* never blocks */ }
    return result;
  } catch {
    return null; // a broken check never blocks the agent
  }
}

function evaluateRepeatedMistakeGates(input = {}) {
  const view = repeatedMistakeView(input);
  // An opted-in metadata block runs first, so an earlier gate's demoted warning cannot hide it.
  return (gateBlocks('cloud-metadata-ssrf') && evaluateCloudMetadataGate(view))
    || evaluateSwarmClaimLostWriteGate(view)
    || evaluateTeamsSingleReplyGate(view)
    || evaluateAzReposPrPublishGate(view)
    || evaluateMablFailureHonestyGate(view)
    || (!gateBlocks('cloud-metadata-ssrf') && evaluateCloudMetadataGate(view));
}

function canonicalizeHookInput(input = {}) {
  if (!input || typeof input !== 'object') return {};
  const rawName = input.tool_name ?? input.toolName ?? '';
  const rawToolInput = input.tool_input ?? input.toolInput ?? {};
  const sessionCwd = effectiveCallCwd(input);
  const callCwd = rawToolInput && rawToolInput.cwd != null ? String(rawToolInput.cwd).trim() : '';
  const patchCwd = resolveToolCallCwd(rawToolInput, { cwd: sessionCwd }) || sessionCwd;
  const { toolName, toolInput: canonicalInput } = canonicalizeToolCall(rawName, rawToolInput, { cwd: patchCwd });
  const toolInput = canonicalInput && typeof canonicalInput === 'object' && !Array.isArray(canonicalInput)
    ? {
      ...canonicalInput,
      ...(callCwd && patchCwd && !canonicalInput.cwd ? { cwd: patchCwd } : {}),
      ...(rawToolInput.repoPath && !canonicalInput.repoPath ? { repoPath: rawToolInput.repoPath } : {}),
    }
    : canonicalInput;
  return {
    ...input,
    tool_name: toolName,
    tool_input: toolInput,
    ...('toolName' in input ? { toolName } : {}),
    ...('toolInput' in input ? { toolInput } : {}),
  };
}

/** Who sent the call, for the audit line: the hook's session id and the host that declared itself (item Q). */
function hookAuditOptions(input = {}) {
  const options = {};
  const sessionId = input.session_id || input.sessionId;
  if (sessionId) options.sessionId = String(sessionId);
  if (input.thumbgate_host) options.host = String(input.thumbgate_host);
  // permission_mode is a field Claude Code's PreToolUse payload carries; a host that sends it without declaring itself is logged as Claude Code.
  else if (input.permission_mode) options.host = 'claude-code';
  return options;
}

function evaluateSendGate(input = {}) {
  try {
    const toolName = input.tool_name || input.toolName || '';
    const toolInput = input.tool_input || input.toolInput || {};
    const { resolveFeedbackDir } = require('./feedback-paths');
    const result = require('./send-gate').evaluate({
      // Cursor runs plugin hooks from the plugin directory; its project is workspace_roots[0].
      feedbackDir: resolveFeedbackDir({ cwd: effectiveCallCwd(input) || process.cwd() }),
      toolName,
      toolInput,
      sessionId: input.session_id || input.sessionId || input.conversation_id || '',
    });
    if (!result) return null;
    try {
      recordStat(result.gate, 'block', null, { toolName, toolInput });
      auditToFeedback(recordAuditEvent({ toolName, toolInput, decision: 'deny', gateId: result.gate, message: result.message, severity: result.severity, source: 'send-gate' }));
    } catch { /* audit is best effort */ }
    return result;
  } catch {
    return null; // a broken state file never blocks the agent
  }
}

function repeatAfterDenyCall(input = {}) {
  const toolInput = input.tool_input || input.toolInput || {};
  return {
    feedbackDir: require('./feedback-paths').resolveFeedbackDir({ cwd: effectiveCallCwd(input) || process.cwd() }),
    sessionId: String(input.session_id || input.sessionId || input.conversation_id || ''),
    toolName: input.tool_name || input.toolName || '',
    toolInput,
  };
}

// A person's "do not retry a denied action" rule (scripts/repeat-after-deny.js).
function evaluateRepeatAfterDeny(input = {}) {
  try {
    const call = repeatAfterDenyCall(input);
    const repeatAfterDeny = require('./auto-promote-gates').repeatAfterDeny;
    if (!repeatAfterDeny.wasDenied(call)) return null;
    const exec = gateExecution({}, { cwd: effectiveCallCwd(input) });
    const learned = require('./auto-promote-gates').loadAutoGates({ feedbackDir: call.feedbackDir }).gates;
    // Same cap as every other learned rule (see loadGatesConfig).
    const gate = (isProTier() ? learned : learned.slice(0, FREE_TIER_MAX_GATES))
      .find((g) => g && g.condition === repeatAfterDeny.CONDITION && g.active !== false && g.disabled !== true
        && !isGateExpired(g) && gateAppliesToProject(g, exec.projectKey, exec));
    if (!gate) return null;
    const result = { decision: 'deny', gate: gate.id, message: gate.message, severity: 'critical', reasoning: [] };
    try {
      recordStat(gate.id, 'block', null, { toolName: call.toolName, toolInput: call.toolInput });
      auditToFeedback(recordAuditEvent({ toolName: call.toolName, toolInput: call.toolInput, decision: 'deny', gateId: gate.id, message: gate.message, severity: 'critical', source: 'repeat-after-deny' }));
    } catch { /* audit is best effort */ }
    return result;
  } catch {
    return null; // a broken state file never blocks the agent
  }
}

// Remember what was denied, so the same call cannot simply be sent again.
function rememberDeniedCall(rawInput, output) {
  try {
    if (!/"permissionDecision"\s*:\s*"deny"|"decision"\s*:\s*"block"/.test(String(output || ''))) return;
    // An admin-override deny has its own approval path; the approved retry must get through.
    if (/Approval request:/.test(String(output))) return;
    // A secret deny that issued the person an approve-once code: the approved retry must get through.
    if (/"systemMessage"\s*:\s*"ThumbGate, for you only/.test(String(output))) return;
    require('./auto-promote-gates').repeatAfterDeny.recordDeny(repeatAfterDenyCall(canonicalizeHookInput(rawInput || {})));
  } catch { /* recording a deny is best effort */ }
}

// A floor finding outside the default hard-block list warns instead of refusing (see DEFAULT_HARD_BLOCK_GATE_IDS).
// -p"$MYSQL_PWD", -p$MYSQL_PWD, --password=$X, or user:$PASS@ in a connection URL.
const DB_PASSWORD_FROM_ENV_RE = /(?:\s-p\s*["']?\$\{?[A-Za-z_]\w*\}?["']?(?=\s|$)|--password=["']?\$\{?[A-Za-z_]\w*\}?["']?(?=\s|$)|:\/\/[^\s:@/]+:\$\{?[A-Za-z_]\w*\}?@)/g;

// A shared-password finding where every password is read from an environment variable: with those references
// removed, the credential check no longer finds a password. A literal anywhere in the command keeps the finding.
function passwordOnlyFromEnv(input) {
  const toolInput = input.tool_input || {};
  const command = String(toolInput.command || '');
  DB_PASSWORD_FROM_ENV_RE.lastIndex = 0;
  if (!DB_PASSWORD_FROM_ENV_RE.test(command)) return false;
  const stripped = command.replace(DB_PASSWORD_FROM_ENV_RE, ' ');
  try {
    const { evaluateTailscaleOctoberAccess } = require('./tailscale-october-access');
    const again = evaluateTailscaleOctoberAccess(repeatedMistakeView({ ...input, tool_input: { ...toolInput, command: stripped } }));
    return !again || (again.denyFailureReason || again.failureReason) !== 'shared_db_password';
  } catch {
    return false;
  }
}

// A floor deny that is not a default hard block, with strict mode off, becomes a counted warning and the
// remaining floors still run (a later catastrophic or self-protect finding must not be skipped).
function demotedFloor(result, input) {
  if (!result || result.decision !== 'deny') return null;
  if (isStrictEnforcement() && !overriddenByOwner(result.gate)) return null;
  const candidate = result.failureReason === 'shared_db_password' && passwordOnlyFromEnv(input)
    ? { ...result, passwordFromEnv: true }
    : result;
  return isDefaultHardBlock(candidate) ? null : warnOnlyResult(candidate);
}

function evaluateUnconditionalHardFloor(rawInput = {}, options = {}) {
  return evaluateUnconditionalHardFloorRaw(rawInput, options);
}

function evaluateUnconditionalHardFloorRaw(rawInput = {}, options = {}) {
  const input = canonicalizeHookInput(rawInput);
  const advisories = [];
  // Returns the finding when it refuses the call; otherwise records it as a warning and lets checking go on.
  const refuses = (result) => {
    if (!result) return null;
    const demoted = demotedFloor(result, input);
    if (demoted) { advisories.push(demoted); return null; }
    return result;
  };

  const secretGuard = evaluateSecretGuard(input, options);
  if (secretGuard && secretGuard.decision === 'deny') return { hardFloor: secretGuard, securityScan: null, advisories: [] };
  if (secretGuard) advisories.push(secretGuard);

  // Opt-in canary file: off unless the user named a decoy credential path (scripts/canary-gate.js).
  const canary = require('./canary-gate').evaluateCanaryGate(input);
  if (canary) return { hardFloor: canary, securityScan: null, advisories };

  let securityScan = evaluateSecurityScan(input);
  if (securityScan && securityScan.decision === 'deny') {
    const demoted = demotedFloor(securityScan, input);
    if (!demoted) return { hardFloor: securityScan, securityScan, advisories };
    securityScan = demoted;
  }

  const financialHardFloor = refuses(evaluateFinancialHardFloor(input, false, options));
  if (financialHardFloor) return { hardFloor: financialHardFloor, securityScan, advisories };

  const selfProtect = evaluateSelfProtectHardFloor(input, options);
  // An "ask" does not end the floor: a later rule that refuses this call still wins.
  const ask = selfProtect && selfProtect.decision === 'ask' ? selfProtect : null;
  if (selfProtect && !ask && refuses(selfProtect)) return { hardFloor: selfProtect, securityScan, advisories };

  // A person's thumbs-down holds the action that drew it, and chat posts pass the send rules (raw URL, "I do not
  // know", a second new bubble). Runs before the tool call on every host path (scripts/send-gate.js).
  const sendGate = refuses(evaluateSendGate(input));
  if (sendGate) return { hardFloor: sendGate, securityScan, advisories };

  // Emails and messages to a person: history read, one agent per contact, owner saw the reply, promises, do-not-contact
  // (scripts/contact-guard.js). By default all but do-not-contact are advice; THUMBGATE_CONTACT_GUARD=block makes them refuse; =off disables.
  const contact = require('./contact-guard').evaluateForHook(input, { record: false });
  if (contact) {
    if (contact.alwaysBlock || require('./contact-guard').mode() === 'block') return { hardFloor: contact, securityScan, advisories };
    advisories.push(warnOnlyResult({ ...contact, advisoryMessage: `${contact.message} (advice only: THUMBGATE_CONTACT_GUARD=block makes this refuse the send.)` }));
  }

  // Content warnings, never blocks: a public social post with no hashtags or no link (scripts/social-post-check.js),
  // and every outbound Microsoft Teams message sent through Graph (scripts/teams-send-check.js).
  for (const check of [
    () => require('./social-post-check').evaluateSocialPostContent(input),
    () => require('./teams-send-check').evaluateTeamsSend(input),
    () => require('./risky-install-check').evaluateRiskyInstall(input), // opt-in: THUMBGATE_RISKY_INSTALLS=1
    () => require('./known-bad-install-check').evaluateKnownBadInstall(input), // opt-in: THUMBGATE_ADVISORY_INSTALLS=1
  ]) {
    try {
      const warning = check();
      if (!warning) continue;
      advisories.push(warning);
      try { recordStat(warning.gate, 'warn', null, { toolName: input.tool_name || input.toolName || '', toolInput: input.tool_input || input.toolInput || {} }); } catch { /* stats are best effort */ }
    } catch { /* a content check never blocks */ }
  }

  const retried = refuses(evaluateRepeatAfterDeny(input));
  if (retried) return { hardFloor: retried, securityScan, advisories };

  const repeated = refuses(evaluateRepeatedMistakeGates(input));
  if (repeated) return { hardFloor: repeated, securityScan, advisories };

  const view = repeatedMistakeView(input);
  const { evaluateTailscaleOctoberAccess } = require('./tailscale-october-access');
  const october = evaluateTailscaleOctoberAccess(view);
  if (october && october.decision === 'warn' && resolveGovernanceMode() !== 'live') advisories.push(october);
  else if (october && october.decision === 'warn') {
    return {
      hardFloor: denyRepeatedMistake(view, {
        ...october,
        decision: 'deny',
        severity: 'critical',
        failureReason: october.denyFailureReason || october.failureReason,
        message: 'Denied database credential in the command: a password does not belong on the laptop. Use an identity that is not pasted into the shell.',
      }),
      securityScan,
      advisories,
    };
  } else if (october) {
    const denied = refuses(denyRepeatedMistake(view, october));
    if (denied) return { hardFloor: denied, securityScan, advisories };
  }

  const { evaluateGitLabSdlcPrompts } = require('./gitlab-sdlc-prompts');
  const sdlc = evaluateGitLabSdlcPrompts(view);
  return {
    hardFloor: (sdlc && refuses(denyRepeatedMistake(view, sdlc))) || ask,
    securityScan,
    advisories,
  };
}

function evaluateFinancialHardFloor(input = {}, consumeReservation = false, options = {}) {
  const toolName = input.tool_name || input.toolName || 'unknown';
  if (isRemedyToolName(toolName)) return null;
  // Igor approved (2026-12-11): the plugin runs hook-pre-tool-use.js beside `gate-check --defer-financial`, so the
  // single-use reservation has exactly one consumer, hook-pre-tool-use.js.
  if (input.thumbgate_defer_financial === true) return null;
  const rawToolInput = input.tool_input ?? input.toolInput;
  const toolInput = rawToolInput && typeof rawToolInput === 'object'
    ? rawToolInput
    : {};
  const normalizedAction = normalizeProviderAction({
    toolName,
    toolInput,
    usage: input.usage || toolInput.usage,
    costUsd: input.costUsd ?? toolInput.costUsd,
    budget: input.budget || toolInput.budget,
  });
  const costControl = buildCostControl(
    normalizedAction,
    input.budget || toolInput.budget || {}
  );
  const financialControl = evaluateFinancialControl({
    toolName,
    toolInput,
    actionProfile: {
      economicAction: undefined,
    },
    costControl,
  }, { ...options, consumeReservation });
  if (financialControl.mode === 'block') {
    const result = {
      decision: 'deny',
      gate: 'financial-control',
      message: financialControl.reasons.join(' '),
      severity: 'critical',
      financialControl,
      reasoning: [
        'Economic actions default to deny at the pre-tool boundary.',
        'Learned policy and advisory memories cannot override this deterministic control.',
      ],
    };
    recordStat('financial-control', 'block', null, { toolName, toolInput });
    const auditRecord = recordAuditEvent({
      toolName,
      toolInput,
      decision: 'deny',
      gateId: 'financial-control',
      message: result.message,
      severity: result.severity,
      source: 'financial-control',
    });
    auditToFeedback(auditRecord);
    return result;
  }
  return null;
}

// Reservations are single-use. They are consumed only after every other gate
// has reached its final allow/warn boundary, never during the preliminary hard
// floor preview. This prevents a later workflow or learned-risk denial from
// burning an approval for an action that did not execute.
function finalizeFinancialAuthorization(input = {}, options = {}) {
  return evaluateFinancialHardFloor(input, true, options);
}

function isBlockingDecision(result) {
  return result?.decision === 'deny' || result?.decision === 'approve';
}

function runHardFloor(input, options = {}) {
  const { hardFloor } = evaluateUnconditionalHardFloor(input, options);
  if (hardFloor) return formatOutput(hardFloor);
  // The operator bypass stops at this floor, and the task scope's system limit is a default hard block.
  try {
    const systemBlock = applyEnforcementPosture(
      evaluateTaskScopeSystemGate(canonicalizeHookInput(input).tool_name || '', loadGovernanceState())
    );
    if (systemBlock && systemBlock.decision === 'deny') return formatOutput(systemBlock);
  } catch { /* unreadable scope state is not a limit */ }
  return null;
}

// ---------------------------------------------------------------------------
function isApprovalGatesEnabled() {
  return process.env.THUMBGATE_APPROVAL_GATES !== '0';
}

// PreToolUse hook interface (stdin/stdout JSON)
// ---------------------------------------------------------------------------

function buildPreToolUseOutput(fields = {}) {
  return {
    hookEventName: 'PreToolUse',
    ...fields,
  };
}

function buildReminderOutput(context) {
  return buildPreToolUseOutput({
    additionalContext: context,
    systemReminder: context,
    thumbgateSystemReminder: context,
  });
}

// ---------------------------------------------------------------------------
// Upgrade nudge: surfaces Pro value at usage milestones and trial expiry.
// Block-action Pro CTA: brief upgrade mention after a deny/warn decision.
// Highest-intent moment — user just saw ThumbGate save them from a mistake.
// ---------------------------------------------------------------------------

function buildBlockActionProCta() {
  try {
    if (process.env.THUMBGATE_NO_NUDGE === '1') return null;
    if (process.env.CI || process.env.GITHUB_ACTIONS) return null;
    if (isProTier()) return null;
    if (isInTrialPeriod()) return null; // Already have full access

    const stats = loadStats();
    const totalBlocks = stats.blocked || 0;
    if (totalBlocks < 5) return null; // Too early — let them experience the product

    if (totalBlocks < 25) {
      return '\n\n💡 Pro: keep this rule searchable, exportable, and visible → thumbgate.ai/go/pro';
    }
    if (totalBlocks < 100) {
      return `\n\n💡 ${totalBlocks} actions blocked. Pro keeps every learned rule active and adds recall and exports → thumbgate.ai/go/pro ($19/mo)`;
    }
    return `\n\n💡 ${totalBlocks} mistakes caught. Your team could use Enterprise shared hosted enforcement → thumbgate.ai/go/pro`;
  } catch (_) {
    return null;
  }
}

// Slack alert from the final, postured decision, so a warn-by-default install never hears "blocked".
const SLACK_ALERT_ACTIONS = { deny: 'block', approve: 'approve', ask: 'approve', warn: 'warn' };
function notifySlackForResult(result) {
  const action = result && SLACK_ALERT_ACTIONS[result.decision];
  if (!action || !result.gate) return;
  try {
    require('./slack-gate-alert').notifyGateEvent({
      gateId: result.gate,
      action,
      toolName: result.toolName || '',
      projectKey: path.basename(process.cwd()),
      message: result.message || '',
    });
  } catch { /* Slack alert is optional and best-effort */ }
}

// A gate with an `unless` condition has a path an agent can take on its own: save proof, satisfy, resend. Lead with it.
function satisfyPathOf(id) {
  try {
    const gate = loadGatesConfig().gates.find((g) => g && g.id === id);
    return gate && typeof gate.unless === 'string' && gate.unless ? gate.unless : null;
  } catch { return null; }
}

// One line under every refusal: what to run to approve it, or that nothing can (a hang with no reason is the failure).
// "Ask the person" appears only when no agent path exists at all (9 Dec 2026 report: it told an agent to hand the work
// to the person while the same message said the gate could be satisfied).
// Only conditions an agent can prove with a fact (a saved send proof, a thread check) lead with the satisfy line.
// Human-granted ones (pr_create_allowed, pr_merge_allowed, egress_approved, break-glass) keep their old hint.
const AGENT_SATISFIABLE = new Set(['outbound_send_evidence', 'pr_threads_checked']);
const GIT_OVERRIDE_GATE_RE = /^(?:force-push|git-|shared-tree-force-)/;

function isGitOverrideGate(gate) {
  return GIT_OVERRIDE_GATE_RE.test(String(gate || '').trim());
}

function approveHint(gate) {
  const id = String(gate || '');
  if (!id) return '';
  const condition = satisfyPathOf(id);
  if (condition && AGENT_SATISFIABLE.has(condition)) return `\nSatisfy: save the proof to a file, run npx thumbgate satisfy --gate ${condition} --evidence <absolute path of the proof file> (or the satisfy_gate tool), then resend within 5 minutes. \`thumbgate unblock\` cannot lift this gate.`;
  let refused = isNeverUnblockable(id);
  if (!refused) { try { refused = Boolean(require('./unblock').refusalFor(id)); } catch { refused = false; } }
  if (refused) return `\nNo override for ${id}: change the command. If it must run as written, ask the person to run it themselves in their own terminal (in Claude Code they type ! before the command) and give them ${isGitOverrideGate(id) ? 'the branch, the expected remote SHA and why' : 'the exact command and why'}. An agent cannot approve it.`;
  return `\nApprove: npx thumbgate unblock ${id} --reason "<why>" --ttl 1h, then retry.`;
}

// The last line of a refusal, machine-readable (scripts/hold-record.js). Never changes the decision.
function holdJsonLine(result) {
  try {
    const holdRecord = require('./hold-record');
    return holdRecord.holdLine(holdRecord.holdFromDeny(result, approveHint(result.gate).trim()));
  } catch { return ''; }
}

function formatOutput(result, behavioralContext) {
  notifySlackForResult(result);
  if (result && result.decision === 'ask') {
    return JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'ask',
        permissionDecisionReason: `[GATE:${result.gate}] ${result.message}`,
      },
    });
  }
  if (!result) {
    // No gate matched — inject behavioral context if available
    if (behavioralContext) {
      return JSON.stringify({
        hookSpecificOutput: buildReminderOutput(behavioralContext),
      });
    }
    return JSON.stringify({});
  }

  // A refusal reaches the model on every retry, so it keeps only the step that says what matched. "Gate X [block] ...",
  // "Manual policy rule ..." and "History: ..." restate the id in [GATE:id] or count past blocks, and stay in the gate log (28 Dec 2026: blocks ran about 1,500 characters).
  const reasoningSteps = Array.isArray(result.reasoning)
    ? result.reasoning.filter((step) => !/^(?:Gate \S+ \[|Manual policy rule|History: )/.test(String(step)))
    : [];
  const reasoningSuffix = reasoningSteps.length ? '\n  Reasoning:\n  • ' + reasoningSteps.join('\n  • ') : '';

  if (result.decision === 'deny') {
    const reminder = behavioralContext ? buildReminderOutput(behavioralContext) : {};
    const reminderSuffix = behavioralContext ? `\n\nSystem reminder:\n${behavioralContext}` : '';
    const proCta = result.gate === 'financial-control' ? '' : (buildBlockActionProCta() || '');
    const hookSpecificOutput = {
      hookEventName: 'PreToolUse',
      ...reminder,
      permissionDecision: 'deny',
      permissionDecisionReason: `[GATE:${result.gate}] ${result.message}${approveHint(result.gate)}${reasoningSuffix}${reminderSuffix}${proCta}${holdJsonLine(result)}`,
    };
    const payload = { hookSpecificOutput };
    if (result.personMessage) payload.systemMessage = result.personMessage; // shown to the person, not the model
    if (result.endTurn) {
      payload.continue = false;
      payload.stopReason = `[GATE:${result.gate}] ${result.message}${approveHint(result.gate)}`;
      hookSpecificOutput.continue = false;
    }
    return JSON.stringify(payload);
  }

  if (result.decision === 'approve') {
    const reminder = behavioralContext ? buildReminderOutput(behavioralContext) : {};
    const reminderSuffix = behavioralContext ? `\n\nSystem reminder:\n${behavioralContext}` : '';
    return JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        ...reminder,
        permissionDecision: 'deny',
        permissionDecisionReason: `[GATE:${result.gate}] APPROVAL REQUIRED: ${result.message} — Ask the human to confirm this action before proceeding.${reasoningSuffix}${reminderSuffix}`,
      },
    });
  }

  if (result.decision === 'warn') {
    // Warnings stay in the agent's context for the whole session, so keep them short.
    // The reasoning is still in the gate log; THUMBGATE_VERBOSE_WARNINGS=1 restores it inline.
    const extra = behavioralContext ? `\n${behavioralContext}` : '';
    const verbose = process.env.THUMBGATE_VERBOSE_WARNINGS === '1';
    const context = `[GATE:${result.gate}] WARNING: ${clipWarning(result.message, verbose)}${verbose ? reasoningSuffix : ''}${extra}`;
    return JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: context,
        ...(behavioralContext ? {
          systemReminder: behavioralContext,
          thumbgateSystemReminder: behavioralContext,
        } : {}),
      },
    });
  }

  return JSON.stringify({});
}

/**
 * Build behavioral context string from recurring feedback patterns.
 * Injected as additionalContext on EVERY tool call so the AI constantly
 * sees its failure patterns — even when no gate blocks.
 */
function buildBehavioralContext(toolName, toolInput) {
  const hybrid = getHybridFeedbackModule();
  if (!hybrid || typeof hybrid.buildHybridState !== 'function') return null;

  try {
    const state = hybrid.buildHybridState({});
    if (!state || !state.recurringNegativePatterns || state.recurringNegativePatterns.length === 0) {
      return null;
    }

    const { fitsAction } = require('./action-lesson-filter');
    const constraints = hybrid.deriveConstraints(state, 20).filter((c) => fitsAction(c, { toolName, toolInput })).slice(0, 2);
    if (constraints.length === 0) return null;

    return `[ThumbGate] Recurring failure patterns (enforce these):\n${constraints.map(c => `  - ${c}`).join('\n')}`;
  } catch {
    return null;
  }
}

/**
 * Build "recent mistakes" context by reading the tail of memory-log.jsonl.
 * Surfaces the 3 most recent negative-signal memories (captured via
 * capture_feedback) as a reminder on EVERY tool call — even when semantic
 * retrieval returns nothing and there are no recurring patterns yet.
 *
 * This plugs the cold-start gap: a mistake captured seconds ago should
 * surface on the very next tool call, not wait for the recurring-pattern
 * threshold (≥2 occurrences) that buildBehavioralContext requires.
 *
 * @param {Object} [options]
 * @param {number} [options.maxAgeMs=86400000] - Only include memories from the last 24h by default
 * @param {number} [options.limit=3]
 * @returns {string|null}
 */
function buildRecentCorrectiveActionsContext(options = {}) {
  const maxAgeMs = typeof options.maxAgeMs === 'number' ? options.maxAgeMs : 24 * 60 * 60 * 1000;
  const limit = typeof options.limit === 'number' ? options.limit : 3;
  const { fitsAction, exampleLine, actionContextOf } = require('./action-lesson-filter');

  let resolveFeedbackDir;
  try {
    ({ resolveFeedbackDir } = require('./feedback-paths'));
  } catch {
    return null;
  }

  let feedbackDir;
  try {
    feedbackDir = resolveFeedbackDir({ cwd: options.cwd });
  } catch {
    return null;
  }

  let targetProjectKey = options.projectKey || null;
  if (!targetProjectKey && options.cwd) {
    try { targetProjectKey = require('./project-identity').resolveLocalProject(options.cwd).projectKey; } catch { /* best-effort */ }
  }
  const matchesProject = targetProjectKey ? require('./project-identity').matchesProject : null;

  const memoryLogPath = path.join(feedbackDir, 'memory-log.jsonl');
  if (!fs.existsSync(memoryLogPath)) return null;

  // Only the tail: this runs on every tool call and the log grows without bound (field report, 8 Dec 2026: an 11 GB
  // store made 1,310 checks time out). The newest entries are at the end.
  let lines;
  try {
    lines = require('./tail-lines').tailLines(memoryLogPath, { maxBytes: 1024 * 1024 });
  } catch {
    return null;
  }
  if (lines.length === 0) return null;

  const cutoff = Date.now() - maxAgeMs;
  const recent = [];

  // Walk from the tail backwards so we get the newest entries first
  for (let i = lines.length - 1; i >= 0 && recent.length < limit; i--) {
    try {
      const entry = JSON.parse(lines[i]);
      if (entry.category !== 'error' && entry.category !== 'learning') continue;
      const ts = entry.timestamp ? Date.parse(entry.timestamp) : NaN;
      if (!Number.isFinite(ts) || ts < cutoff) continue;
      if (matchesProject && !matchesProject(entry, targetProjectKey)) continue;
      if (!fitsAction(`${entry.title || ''} ${entry.content || ''}`, { ...options, tags: entry.tags })) continue;
      recent.push(entry);
    } catch {
      // skip malformed line
    }
  }

  if (recent.length === 0) return null;

  // A thumbs-up is stored as a 'learning' memory. It is something to keep doing,
  // so it gets its own block instead of being listed under "do NOT repeat".
  const mistakes = recent.filter((m) => m.category === 'error').map((m) => {
    const title = String(m.title || '').replace(/^MISTAKE:\s*/, '').slice(0, 140);
    const content = String(m.content || '');
    const avoidMatch = content.match(/How to avoid:\s*([^\n]+)/i);
    const advice = avoidMatch ? avoidMatch[1].trim().slice(0, 220) : null;
    const example = exampleLine(m, actionContextOf(options.toolName, options.toolInput));
    return (advice ? `  • ${title}\n    → ${advice}` : `  • ${title}`) + example;
  });
  const approved = recent.filter((m) => m.category === 'learning').map((m) => {
    const title = String(m.title || '').replace(/^(SUCCESS|LEARNING):\s*/, '').slice(0, 140);
    return `  • ${title}`;
  });

  const blocks = [];
  if (mistakes.length > 0) blocks.push(`[ThumbGate] Recent mistakes (last 24h) — do NOT repeat:\n${mistakes.join('\n')}`);
  if (approved.length > 0) blocks.push(`[ThumbGate] Recently approved with a thumbs-up (last 24h) — keep doing this:\n${approved.join('\n')}`);
  return blocks.join('\n');
}

/**
 * Build per-action lesson context: retrieve semantically-relevant lessons for this
 * specific tool call and inject the top negative ones into hook output so the agent
 * sees its past mistakes BEFORE executing the action (not after).
 *
 * This is the enforcement mechanism that turns ThumbGate from a passive log into an
 * active governor. Without this, lessons stay in the DB and never get surfaced at
 * decision time — so the agent repeats mistakes.
 */
function buildRelevantLessonContext(toolName, toolInput, options = {}) {
  if (!toolName) return null;

  const { retrieveRelevantLessons, calculateRetrievalEntropy } = loadOptionalModule("./lesson-retrieval", () => ({ retrieveRelevantLessons: () => [], calculateRetrievalEntropy: () => 0 }));

  // Extract a searchable action context from the tool input
  const actionContext = extractActionContext(toolName, toolInput);
  if (!actionContext) return null;

  try {
    const lessons = retrieveRelevantLessons(toolName, actionContext, {
      maxResults: 3,
      cwd: resolveToolCallCwd(toolInput, options) || undefined,
      project: options.project,
    });

    const entropy = calculateRetrievalEntropy(lessons);
    if (entropy > KNOWLEDGE_ENTROPY_THRESHOLD) {
      return buildKnowledgeConflictContext(toolName, toolInput, lessons, entropy);
    }
    return formatNegativeLessonContext(lessons, { toolName, actionContext, sessionId: options.sessionId, seenDir: options.seenDir });
  } catch {
    return null;
  }
}

/**
 * Async counterpart of buildRelevantLessonContext: uses HYBRID (dense embeddings +
 * lexical) retrieval so the agent is warned about semantically-related past mistakes
 * even when they share no keywords with the current action. Wired into runAsync.
 * Degrades to the lexical result automatically when no embedder is available.
 */
async function buildRelevantLessonContextAsync(toolName, toolInput, options = {}) {
  if (!toolName) return null;

  const { retrieveRelevantLessonsAsync, retrieveRelevantLessons, calculateRetrievalEntropy } = loadOptionalModule(
    './lesson-retrieval',
    () => ({ retrieveRelevantLessonsAsync: null, retrieveRelevantLessons: () => [], calculateRetrievalEntropy: () => 0 }),
  );

  const actionContext = extractActionContext(toolName, toolInput);
  if (!actionContext) return null;

  try {
    const retrievalOpts = {
      maxResults: 3,
      cwd: resolveToolCallCwd(toolInput, options) || undefined,
      project: options.project,
    };
    const lessons = retrieveRelevantLessonsAsync && !options.lexicalOnly
      ? await retrieveRelevantLessonsAsync(toolName, actionContext, retrievalOpts)
      : retrieveRelevantLessons(toolName, actionContext, retrievalOpts);
    
    // Knowledge Conflict Detection: if retrieved lessons have high sentiment entropy,
    // it indicates conflicting past evidence. Warn by default; hard-block only in
    // strict mode for external/destructive side-effect commands.
    const entropy = calculateRetrievalEntropy(lessons);
    if (entropy > KNOWLEDGE_ENTROPY_THRESHOLD) {
      return buildKnowledgeConflictContext(toolName, toolInput, lessons, entropy);
    }

    return formatNegativeLessonContext(lessons, { toolName, actionContext, sessionId: options.sessionId, seenDir: options.seenDir });
  } catch {
    return null;
  }
}

/**
 * Shared formatter: render the negative (mistake) lessons that survived retrieval
 * into the PreToolUse warning block. Retrieval already filters by relevance, so any
 * negative lesson present is relevant enough to surface.
 */
function formatNegativeLessonContext(lessons, options = {}) {
  const { lessonSharesAction, takeUnseenLessons, presentableLesson } = require('./lesson-hook-relevance');
  const shown = new Map();
  const relevant = (lessons || []).filter((l) => {
    if (l.signal !== 'negative') return false;
    const text = presentableLesson({
      title: String(l.title || '').replace(/^MISTAKE:\s*/, ''),
      advice: extractAvoidanceAdvice(l.content),
    }, options.actionContext);
    if (!text) return false;
    shown.set(l, text);
    if (options.actionContext && !lessonSharesAction(l, options)) return false;
    const score = Number(l.rerankedScore ?? l.relevanceScore ?? 0);
    return score >= MIN_LESSON_INJECTION_RELEVANCE;
  });
  const negative = takeUnseenLessons(relevant, { ...options, max: require('./action-lesson-filter').MAX_LESSONS_PER_CALL });
  if (negative.length === 0) return null;

  const formatted = negative.map((l) => {
    const { advice } = shown.get(l);
    const title = shown.get(l).title.slice(0, 140);
    const body = (advice ? `  • ${title}\n    → ${advice}` : `  • ${title}`) + require('./action-lesson-filter').exampleLine(l, options.actionContext);
    const notes = [l.graph?.lineageNote, l.graph?.conflictNote].filter(Boolean);
    return body + notes.map(note => `\n    ↳ ${String(note).slice(0, 220)}`).join('');
  });

  return `[ThumbGate] Past mistakes relevant to this action — read before proceeding:\n${formatted.join('\n')}`;
}

function isStrictKnowledgeConflictMode() {
  return process.env.THUMBGATE_STRICT_KNOWLEDGE_CONFLICT === '1'
    || process.env.THUMBGATE_STRICT_KNOWLEDGE_CONFLICT === 'true';
}

function isKnowledgeConflictHardBlockAction(toolName, toolInput = {}) {
  if (!isStrictKnowledgeConflictMode()) return false;
  if (EDIT_LIKE_TOOLS.has(toolName)) return true;
  if (toolName !== 'Bash') return false;
  return KNOWLEDGE_CONFLICT_STRICT_BASH_PATTERN.test(String(toolInput.command || ''));
}

function buildKnowledgeConflictContext(toolName, toolInput, lessons, entropy) {
  // Issue #3689: high entropy means the scorer disagrees with itself. Do NOT
  // inject a disclaimer + noisy lessons into unrelated tool calls — suppress.
  // Strict mode may still hard-block destructive/external side effects.
  const message = `Knowledge conflict: retrieved lessons disagree for this action (entropy ${entropy}).`;

  if (isKnowledgeConflictHardBlockAction(toolName, toolInput)) {
    recordStat('retrieval_entropy_high', 'block', null, { toolName, toolInput });
    return {
      decision: 'deny',
      gate: 'knowledge-conflict-gate',
      message: `✗ THUMBGATE: ${message} Strict mode is enabled for destructive or external side-effect actions; verify intent or narrow the task before proceeding.`,
      severity: 'high',
    };
  }

  // Count as log (not warn): we intentionally did not inject context.
  recordStat('retrieval_entropy_high', 'log', null, { toolName, toolInput });
  return null;
}

function extractActionContext(toolName, toolInput) {
  if (!toolInput) return toolName;
  const parts = [toolName];
  if (toolInput.command) parts.push(String(toolInput.command).slice(0, 400));
  if (toolInput.file_path) parts.push(String(toolInput.file_path));
  if (toolInput.content) parts.push(String(toolInput.content).slice(0, 600));
  if (toolInput.new_string) parts.push(String(toolInput.new_string).slice(0, 600));
  if (toolInput.old_string) parts.push(String(toolInput.old_string).slice(0, 240));
  if (toolInput.description) parts.push(String(toolInput.description).slice(0, 200));
  if (toolInput.prompt) parts.push(String(toolInput.prompt).slice(0, 400));
  if (toolInput.pattern) parts.push(String(toolInput.pattern).slice(0, 200));
  return sanitizeFeedbackText(parts.filter(Boolean).join(' ')) || toolName;
}

function extractAvoidanceAdvice(content) {
  if (!content) return null;
  // Extract the "How to avoid:" section if present
  const match = content.match(/How to avoid:\s*([^\n]+)/i);
  if (match) return match[1].trim().slice(0, 220);
  return null;
}

function mergeContextStrings(...ctxs) {
  return ctxs.filter((c) => typeof c === 'string' && c.length > 0).join('\n\n') || null;
}

function buildDesignSelfCorrectionContext(toolName, toolInput = {}) {
  try {
    const filePath = String(toolInput.file_path || toolInput.filePath || '').trim();
    const hasVisual = Array.isArray(toolInput.visualFindings) && toolInput.visualFindings.length > 0;
    const isUiFile = /\.(?:html?|jsx|tsx|css)$/i.test(filePath);
    if (!hasVisual && (!EDIT_LIKE_TOOLS.has(toolName) || !isUiFile)) return null;
    const source = String(toolInput.content ?? toolInput.new_string ?? toolInput.sourceCode ?? '');
    if (!source && !hasVisual) return null;
    if (source.length > 262144) return null;
    const { inspectAndPatchDesignSource } = require('../src/openshell-lovable-engine');
    const report = inspectAndPatchDesignSource(source, {
      filePath: filePath || null,
      visualFindings: toolInput.visualFindings,
    });
    if (!report || report.issueCount === 0) return null;
    const lines = report.patches.slice(0, 5).map((p) => {
      const tw = p.tailwindPatch?.add?.length ? ` | Tailwind +[${p.tailwindPatch.add.join(' ')}]` : '';
      return `  • [${p.type}] ${p.selector || p.astPath}: CSS { ${p.cssOverride} }${tw}`;
    });
    return `[ThumbGate Active Design Engine] ${report.issueCount} layout/AST optimization(s) auto-synthesized:\n${lines.join('\n')}`;
  } catch {
    return null;
  }
}

// A shell command the gates let through is the one a later thumbs-down is about. Keep the latest few per session so
// the thumbs-down hook can attach it and two identical thumbs-downs can become a gate. Never blocks the hook.
function rememberAllowedShellCommand(rawInput, output) {
  try {
    const input = canonicalizeHookInput(rawInput || {});
    const toolName = input.tool_name || input.toolName || '';
    if (toolName !== 'Bash') return;
    const toolInput = input.tool_input || input.toolInput || {};
    const command = toolInput.command || toolInput.cmd;
    if (!command || /"permissionDecision"\s*:\s*"deny"|"decision"\s*:\s*"block"/.test(String(output || ''))) return;
    // A call the person approved once carried a value the secret check flagged: never keep its text.
    if (APPROVED_ONCE_COMMANDS.has(command) || /Allowed once: the person approved/.test(String(output || ''))) return;
    const { resolveFeedbackDir } = require('./feedback-paths');
    require('./recent-commands').recordCommand({
      feedbackDir: resolveFeedbackDir({ cwd: effectiveCallCwd(input) || process.cwd() }),
      sessionId: input.session_id || input.sessionId || input.conversation_id || '',
      command,
    });
  } catch { /* recording a command is best effort */ }
}

// Hook-facing entry. The first real block (then at most once per 7 days) carries one upgrade line in
// the host-shown `systemMessage`; the reason the model reads is untouched. See first-block-upsell.js.
async function runAsync(rawInput, runOptions = {}) {
  const output = await runAsyncCore(rawInput, runOptions);
  rememberContactSend(rawInput, output);
  // Pax and Kiro record it themselves, after their own final verdict.
  if (runOptions.recordAllowed !== false) rememberAllowedShellCommand(rawInput, output);
  rememberDeniedCall(rawInput, output);
  try {
    return require('./first-block-upsell').withFirstBlockUpsell(output);
  } catch {
    return output;
  }
}

// Warn-only: a command that would print a secret into the terminal and the agent transcript. It is an
// advisory, not a gate, so it can never pre-empt a deny from any later check (mergeAdvisories).
const SECRET_NAME = '[A-Za-z0-9_]*(?:API_?KEY|SECRET|TOKEN|PASSWORD|PRIVATE_KEY|ACCESS_KEY)(?![A-Za-z0-9_]*_(?:FILE|PATH|DIR|NAME|ID|URL|TTL)(?![A-Za-z0-9_]))[A-Za-z0-9_]*';
const PRINTS_VAR = new RegExp(`\\$\\{?${SECRET_NAME}(?![A-Za-z0-9_]|:?\\+)`);
const PRINTS_CODE = [
  /(?:console\.log|JSON\.stringify)\([^)]*(?<!Object\.keys\()process\.env(?![.[\w])/,
  new RegExp(`console\\.log\\([^)]*process\\.env(?:\\.|\\[\\\\?["'])${SECRET_NAME}`),
  new RegExp(`\\s(?:-p|--print)\\s+["']\\s*process\\.env(?:(?![.[\\w])|(?:\\.|\\[\\\\?["'])${SECRET_NAME})`),
  /print\(.*os\.environ(?![.[\w]|\.get)/,
  /print\(.*os\.environ\.(?:copy|items)\(/,
  new RegExp(`print\\(.*os\\.(?:getenv\\(|environ(?:\\.get\\(|\\[))\\s*\\\\?["']${SECRET_NAME}`),
];

function segmentPrintsSecret(segment, next) {
  // A stderr-only redirect leaves the printed value on screen.
  const cmd = segment.replace(/(?<![\w"'])2>>?\s*\/dev\/null/g, '').trim().replace(/^(?:(?:\(|then\s|do\s|sudo\s|[A-Za-z_]\w*=[^\s$`"']*\s)\s*)+/, '');
  const bare = cmd.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, '""');
  if (/(?:^|[^0-9>&])1?>>?(?![>&])(?!\s*\/dev\/(?:stderr|stdout|tty))/.test(bare)) return false;
  if (/^(?:wc|shasum|sha\d+sum|grep\s+-[A-Za-z]*q|cut\s+-d=\s+-f1)\b/.test(next) || /--(?:password-stdin|with-token)\b/.test(next)) return false;
  if (/^(?:echo|printf)\s/.test(cmd)) {
    // Single-quoted text and \$ are literal; apostrophes inside double quotes are not quoting.
    return PRINTS_VAR.test(cmd.replace(/\\[\s\S]|"(?:\\.|[^"\\])*"|'[^']*'/g, (m) => (m[0] === '"' ? m.replace(/\\\$/g, '') : '')));
  }
  if (/^(?:env|printenv)\s*\)?$/.test(cmd)) return !/^grep\b/.test(next) || /SECRET|TOKEN|KEY|PASS/i.test(next);
  if (/^printenv\s/.test(cmd)) return new RegExp(`\\s${SECRET_NAME}(?![A-Za-z0-9_])`).test(cmd);
  if (/^gh\s+auth\s+token\b/.test(cmd)) return !/^(?:pbcopy|xclip|wl-copy|gh\s+secret\s+set)\b/.test(next);
  if (/^docker\s+inspect\b/.test(cmd)) return /\.Config\.Env\b/.test(cmd);
  if (/^(?:node|python3?)\s+(?:-e|-p|-c|--eval|--print)\s/.test(cmd)) return PRINTS_CODE.some((re) => re.test(cmd));
  return false;
}

function secretPrintAdvisory(toolName, toolInput = {}) {
  if (toolName !== 'Bash' || typeof toolInput.command !== 'string' || toolInput.command.length > MAX_COMMAND_SCAN_CHARS) return null;
  const parts = toolInput.command.replace(/\d?>&\d/g, '')
    .match(/(?:"(?:\\.|[^"\\])*"|'[^']*'|\\.|[^;&|\n"'\\])+|\|\||&&|[;&|\n]/g) || [];
  const hit = parts.some((part, i) => segmentPrintsSecret(part, parts[i + 1] === '|' ? String(parts[i + 2] || '').trim() : ''));
  return hit ? { decision: 'warn', gate: 'secret-print', severity: 'high', message: 'This prints a secret into the terminal and the agent transcript. Check that it is set instead: test -n "$NAME".' } : null;
}

// Advisory hard-floor findings (warn-only precision fixes) never block. They surface as
// a warning unless a later gate already blocks, in which case that block stands.
function mergeAdvisories(result, advisories = []) {
  if (!advisories || !advisories.length) return result;
  if (isBlockingDecision(result)) return result;
  const lead = advisories[0];
  const message = advisories.map((item) => `[${item.gate}] ${item.message}`).join(' ');
  if (!result || result.decision !== 'warn') {
    return { ...lead, decision: 'warn', message: advisories.length > 1 ? message : lead.message };
  }
  return { ...result, message: `${result.message} ${message}` };
}

async function runAsyncCore(rawInput, runOptions = {}) {
  const input = canonicalizeHookInput(rawInput);
  const callCwd = effectiveCallCwd(input, runOptions);
  const floorOpts = callCwd ? { cwd: callCwd } : {};
  const { hardFloor, securityScan, advisories } = evaluateUnconditionalHardFloor(input, floorOpts);
  if (hardFloor) return formatOutput(hardFloor);

  const toolName = input.tool_name || '';
  const toolInput = input.tool_input || {};
  const printed = secretPrintAdvisory(toolName, toolInput);
  if (printed) advisories.push(printed);
  const actionCwd = resolveToolCallCwd(toolInput, floorOpts) || undefined;
  const safeSecretStorageWrite = isSafeSecretStorageWrite(toolName, toolInput, actionCwd || process.cwd());

  const sequenceGuard = evaluateSequenceState(toolName, toolInput);
  if (sequenceGuard && sequenceGuard.decision === 'deny') {
    return formatOutput(applyEnforcementPosture(sequenceGuard));
  }

  const result = await evaluateGatesAsync(toolName, toolInput, undefined, { ...hookAuditOptions(input), ...(callCwd ? { cwd: callCwd } : {}), approvedGateIds: runOptions.approvedGateIds });

  // Attach security warnings to allow/warn results
  if (securityScan && securityScan.decision === 'warn') {
    if (result) {
      // A demoted floor (demotedFloor) is a plain warn result without the nested scan object.
      result.securityWarnings = (securityScan.securityScan && securityScan.securityScan.findings) || securityScan.findings || [];
      result.reasoning = (result.reasoning || []).concat(securityScan.reasoning);
      // A flat scan warning has no findings list: keep its message in the default output next to the other gate's.
      if (!result.securityWarnings.length && securityScan.message && result.message && !String(result.message).includes(securityScan.message)) result.message = result.message + '\n' + securityScan.message;
    } else {
      return formatOutput(mergeAdvisories(securityScan, advisories));
    }
  }

  
  const behavioralContext = safeSecretStorageWrite ? null : buildBehavioralContext(toolName, toolInput);
  // Only a warning or no result prints the lesson text; any other call must not record the lesson as shown.
  const posturedResult = applyEnforcementPosture(result);
  // Lessons are scoped to this call's project (field report, 4 Dec 2026: no cwd reached retrieval, so other
  // projects' lessons leaked in). `skipLessons` (gate-check's default) leaves lessons to the prompt hook.
  const lessonCwd = resolveToolCallCwd(toolInput, { cwd: callCwd }) || callCwd;
  const lessonContext = safeSecretStorageWrite || runOptions.skipLessons === true ? null : await buildRelevantLessonContextAsync(toolName, toolInput, { sessionId: lessonSessionId(input, posturedResult), lexicalOnly: runOptions.lexicalLessons === true, cwd: lessonCwd, sessionCwd: callCwd ?? '' });
  
  if (lessonContext && lessonContext.decision === "deny") {
    return formatOutput(applyEnforcementPosture(lessonContext));
  }

  if (isBlockingDecision(posturedResult)) {
    return askOwner(posturedResult, input, (gate) => runAsyncCore(rawInput, { ...runOptions, approvedGateIds: [...(runOptions.approvedGateIds || []), gate] }));
  }

  const financialAuthorization = finalizeFinancialAuthorization(input);
  if (financialAuthorization) {
    const demoted = demotedFloor(financialAuthorization, input);
    if (!demoted) return formatOutput(financialAuthorization);
    advisories.push(demoted);
  }
  
  const recentContext = buildRecentCorrectiveActionsContext({ toolName, toolInput, cwd: lessonCwd });
  const designContext = safeSecretStorageWrite ? null : buildDesignSelfCorrectionContext(toolName, toolInput);
  const combinedContext = combineWithSessionDedupe(input, lessonContext, recentContext, behavioralContext, designContext);
  return formatOutput(mergeAdvisories(posturedResult, advisories), combinedContext);

}

// A send that every gate let through is the contact's last send attempt (scripts/contact-guard.js). Never throws.
function rememberContactSend(rawInput, output) {
  try {
    const parsed = JSON.parse(output);
    const verdict = (parsed.hookSpecificOutput && parsed.hookSpecificOutput.permissionDecision) || parsed.decision || '';
    if (verdict === 'deny' || verdict === 'block' || verdict === 'ask') return;
    require('./contact-guard').recordAllowed(canonicalizeHookInput(rawInput));
  } catch { /* the guard never breaks a call */ }
}

function run(rawInput) {
  const output = runCore(rawInput);
  rememberContactSend(rawInput, output);
  rememberDeniedCall(rawInput, output);
  return output;
}

function runCore(rawInput, runOptions = {}) {
  const input = canonicalizeHookInput(rawInput);
  const callCwd = effectiveCallCwd(input, runOptions);
  const floorOpts = callCwd ? { cwd: callCwd } : {};
  const { hardFloor, securityScan, advisories } = evaluateUnconditionalHardFloor(input, floorOpts);
  if (hardFloor) return formatOutput(hardFloor);

  const toolName = input.tool_name || '';
  const toolInput = input.tool_input || {};
  const printed = secretPrintAdvisory(toolName, toolInput);
  if (printed) advisories.push(printed);
  const actionCwd = resolveToolCallCwd(toolInput, floorOpts) || undefined;
  const safeSecretStorageWrite = isSafeSecretStorageWrite(toolName, toolInput, actionCwd || process.cwd());

  const sequenceGuard = evaluateSequenceState(toolName, toolInput);
  if (sequenceGuard && sequenceGuard.decision === 'deny') {
    return formatOutput(applyEnforcementPosture(sequenceGuard));
  }

  const result = evaluateGates(toolName, toolInput, undefined, { ...hookAuditOptions(input), ...(callCwd ? { cwd: callCwd } : {}), approvedGateIds: runOptions.approvedGateIds });

  // Attach security warnings to allow/warn results
  if (securityScan && securityScan.decision === 'warn') {
    if (result) {
      // A demoted floor (demotedFloor) is a plain warn result without the nested scan object.
      result.securityWarnings = (securityScan.securityScan && securityScan.securityScan.findings) || securityScan.findings || [];
      result.reasoning = (result.reasoning || []).concat(securityScan.reasoning);
      // A flat scan warning has no findings list: keep its message in the default output next to the other gate's.
      if (!result.securityWarnings.length && securityScan.message && result.message && !String(result.message).includes(securityScan.message)) result.message = result.message + '\n' + securityScan.message;
    } else {
      return formatOutput(mergeAdvisories(securityScan, advisories));
    }
  }

  
  const behavioralContext = safeSecretStorageWrite ? null : buildBehavioralContext(toolName, toolInput);
  // Only a warning or no result prints the lesson text; any other call must not record the lesson as shown.
  const posturedResult = applyEnforcementPosture(result);
  const lessonCwd = resolveToolCallCwd(toolInput, { cwd: callCwd }) || callCwd;
  const lessonContext = safeSecretStorageWrite ? null : buildRelevantLessonContext(toolName, toolInput, { cwd: lessonCwd, sessionCwd: callCwd ?? '', sessionId: lessonSessionId(input, posturedResult) });
  
  if (lessonContext && lessonContext.decision === "deny") {
    return formatOutput(applyEnforcementPosture(lessonContext));
  }

  if (isBlockingDecision(posturedResult)) {
    return askOwner(posturedResult, input, (gate) => runCore(rawInput, { ...runOptions, approvedGateIds: [...(runOptions.approvedGateIds || []), gate] }));
  }

  const financialAuthorization = finalizeFinancialAuthorization(input);
  if (financialAuthorization) {
    const demoted = demotedFloor(financialAuthorization, input);
    if (!demoted) return formatOutput(financialAuthorization);
    advisories.push(demoted);
  }
  
  const recentContext = buildRecentCorrectiveActionsContext({ toolName, toolInput, cwd: lessonCwd });
  const designContext = safeSecretStorageWrite ? null : buildDesignSelfCorrectionContext(toolName, toolInput);
  const combinedContext = combineWithSessionDedupe(input, lessonContext, recentContext, behavioralContext, designContext);
  return formatOutput(mergeAdvisories(posturedResult, advisories), combinedContext);

}

// The session to record a shown lesson under: none when this result will not print the lesson text.
function lessonSessionId(input, result) {
  if (result && result.decision !== 'warn') return undefined;
  return input.session_id || input.sessionId || input.conversation_id;
}

// Recent-corrections and recurring-pattern text is identical call after call; inject it
// only when it changed since the last injection in this session. Lesson context (matched to
// the current tool call) and design context (derived from this call's content) always pass.
function combineWithSessionDedupe(input, lessonContext, recentContext, behavioralContext, designContext) {
  const { dedupeSessionContext, enforceInjectionBudget, logInjection } = require('./session-context-dedupe');
  const sessionId = input.session_id || input.sessionId || '';
  [lessonContext, recentContext, behavioralContext] = require('./action-lesson-filter').capLessonBlocks([lessonContext, recentContext, behavioralContext]);
  const staticContext = mergeContextStrings(recentContext, behavioralContext);
  const injectedStatic = dedupeSessionContext(sessionId, staticContext);
  const before = mergeContextStrings(lessonContext, staticContext, designContext);
  const rawAfter = mergeContextStrings(lessonContext, injectedStatic, designContext);
  const after = rawAfter ? enforceInjectionBudget(rawAfter) : rawAfter;
  if (before) {
    logInjection({
      ts: new Date().toISOString(),
      session: String(sessionId).slice(0, 12),
      tool: input.tool_name || '',
      bytesBefore: Buffer.byteLength(before),
      bytesAfter: after ? Buffer.byteLength(after) : 0,
    });
  }
  return after;
}


// A command can be spelled many ways without changing what it does: `sudo git …`,
// `"git" …`, `/usr/bin/git …`, `GIT_DIR=… git …`, a chained `echo hi && git …`, or a git
// global option before the subcommand. Roughly fifteen helpers below read
// `toolInput.command` and run their own analysis on it, so patching each one individually
// is how a spelling gets missed — that happened twice while fixing this.
//
// Instead: evaluate normally, and ONLY IF nothing matched, evaluate once more against the
// canonicalized command. Every helper is covered without touching any of them, and it is
// strictly additive — a command that already matched never reaches the second pass, so no
// existing verdict changes and no stat is recorded twice.
function canonicalRetryInput(toolName, toolInput) {
  if (toolName !== 'Bash') return null;
  const original = String((toolInput && toolInput.command) || '');
  if (!original) return null;
  // Flattening a heredoc onto one line would put its body back in command position, so clean inert push text first.
  const base = /git\s+push/.test(original) ? textWithoutInertForcePushMentions(original) : original;
  const canonical = canonicalizeCommandForGates(base);
  if (!canonical || canonical === original) return null;
  return { ...toolInput, command: canonical, originalCommand: original };
}

function oneShotPayloadNeedsControl(toolName, toolInput) {
  if (!toolInput || typeof toolInput !== 'object' || Array.isArray(toolInput)) return false;
  const name = String(toolName || '');
  const status = typeof toolInput.status === 'string' ? toolInput.status.trim().toLowerCase() : '';
  if ((name === 'record_task_outcome' || name === 'verify_claim') && (status === 'completed' || status === 'done')) {
    return true;
  }
  if (toolInput.modelSaysDone === true || toolInput.goalDone === true) return true;
  const flag = (value) => value === true || value === 1 || value === 'true';
  if (flag(toolInput.budgetExhausted) || flag(toolInput.uncapped) || flag(toolInput.irreversible) || flag(toolInput.approvalRequired)) {
    return true;
  }
  return Object.prototype.hasOwnProperty.call(toolInput, 'quotedUsd');
}

function oneshotUnreadableDeny() {
  const message = 'ThumbGate could not read the OneShot control. The call is held. [oneshot-control]';
  return {
    decision: 'deny',
    gate: 'oneshot-control',
    ruleId: 'control_unreadable',
    reason: message,
    message,
    severity: 'high',
  };
}

function applyOneShotPretool(toolName, toolInput) {
  let mod = null;
  try {
    mod = require('./action-receipts');
  } catch {
    mod = null;
  }
  const needs = mod && typeof mod.oneShotPayloadNeedsControl === 'function'
    ? mod.oneShotPayloadNeedsControl(toolName, toolInput)
    : oneShotPayloadNeedsControl(toolName, toolInput);
  if (!needs) return null;
  if (!mod || typeof mod.evaluateOneShotPretool !== 'function') return oneshotUnreadableDeny();
  try {
    return mod.evaluateOneShotPretool(toolName, toolInput);
  } catch {
    return oneshotUnreadableDeny();
  }
}
function applyBrandStandardsHook(toolName, toolInput) {
  try {
    const { applyBrandStandardsPretool } = require('./brand-standards-gate');
    return applyBrandStandardsPretool(toolName, toolInput);
  } catch {
    return null;
  }
}

async function evaluateGatesAsync(toolName, toolInput, configPath, options = {}) {
  const oneshot = applyOneShotPretool(toolName, toolInput);
  if (oneshot) return oneshot;
  const direct = await evaluateGatesAsyncInner(toolName, toolInput, configPath, options);
  if (direct) return direct;
  const brandStandards = applyBrandStandardsHook(toolName, toolInput);
  if (brandStandards) return brandStandards;
  const retry = canonicalRetryInput(toolName, toolInput);
  if (!retry) return null;
  return evaluateGatesAsyncInner(toolName, retry, configPath, options);
}

function evaluateGates(toolName, toolInput, configPath, options = {}) {
  const oneshot = applyOneShotPretool(toolName, toolInput);
  if (oneshot) return oneshot;
  const direct = evaluateGatesInner(toolName, toolInput, configPath, options);
  if (direct) return direct;
  const brandStandards = applyBrandStandardsHook(toolName, toolInput);
  if (brandStandards) return brandStandards;
  const retry = canonicalRetryInput(toolName, toolInput);
  if (!retry) return null;
  return evaluateGatesInner(toolName, retry, configPath, options);
}

// ---------------------------------------------------------------------------
// Session action tracking and claim verification
// ---------------------------------------------------------------------------

function loadSessionActions() {
  const actions = loadJSON(module.exports.SESSION_ACTIONS_PATH);
  const now = Date.now();
  const valid = {};

  for (const [key, entry] of Object.entries(actions)) {
    if (!entry || typeof entry !== 'object') continue;
    if (!entry.timestamp || (now - entry.timestamp) >= SESSION_ACTION_TTL_MS) continue;
    valid[key] = entry;
  }

  if (Object.keys(valid).length !== Object.keys(actions).length) {
    saveSessionActions(valid);
  }

  return valid;
}

function saveSessionActions(actions) {
  saveJSON(module.exports.SESSION_ACTIONS_PATH, actions);
}

function trackAction(actionId, metadata = {}) {
  const normalizedActionId = String(actionId || '').trim();
  if (!normalizedActionId) {
    throw new Error('actionId is required');
  }
  if (metadata !== null && typeof metadata !== 'object') {
    throw new Error('metadata must be an object when provided');
  }

  const actions = loadSessionActions();
  actions[normalizedActionId] = {
    timestamp: Date.now(),
    metadata: metadata || {},
  };
  saveSessionActions(actions);
  return actions[normalizedActionId];
}

function hasAction(actionId) {
  const normalizedActionId = String(actionId || '').trim();
  if (!normalizedActionId) return false;
  const actions = loadSessionActions();
  return Boolean(actions[normalizedActionId]);
}

function listSessionActions() {
  return loadSessionActions();
}

function clearSessionActions() {
  saveSessionActions({});
}

function loadClaimGateFile(filePath, { allowMissing = true } = {}) {
  if (!fs.existsSync(filePath)) {
    if (allowMissing) return { claims: [] };
    throw new Error(`Claim gates config not found: ${filePath}`);
  }

  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (!parsed || !Array.isArray(parsed.claims)) {
    throw new Error(`Invalid claim gates config: ${filePath}`);
  }
  return parsed;
}

function saveCustomClaimGates(config) {
  fs.mkdirSync(path.dirname(module.exports.CUSTOM_CLAIM_GATES_PATH), { recursive: true });
  fs.writeFileSync(module.exports.CUSTOM_CLAIM_GATES_PATH, JSON.stringify(config, null, 2) + '\n');
}

function loadClaimGates() {
  const defaults = loadClaimGateFile(module.exports.DEFAULT_CLAIM_GATES_PATH, { allowMissing: false });
  const custom = loadClaimGateFile(module.exports.CUSTOM_CLAIM_GATES_PATH);
  const mergedByPattern = new Map();

  for (const claim of defaults.claims) {
    mergedByPattern.set(claim.pattern, claim);
  }
  for (const claim of custom.claims) {
    mergedByPattern.set(claim.pattern, claim);
  }

  return {
    version: Math.max(defaults.version || 1, custom.version || 1),
    claims: Array.from(mergedByPattern.values()),
  };
}

function registerClaimGate(claimPattern, requiredActions, blockMessage) {
  const normalizedPattern = String(claimPattern || '').trim();
  if (!normalizedPattern) {
    throw new Error('claimPattern is required');
  }
  if (!Array.isArray(requiredActions) || requiredActions.length === 0) {
    throw new Error('requiredActions must be a non-empty array');
  }

  const normalizedActions = requiredActions
    .map((actionId) => String(actionId || '').trim())
    .filter(Boolean);
  if (normalizedActions.length === 0) {
    throw new Error('requiredActions must contain at least one non-empty action id');
  }

  const custom = loadClaimGateFile(module.exports.CUSTOM_CLAIM_GATES_PATH);
  const existingIndex = custom.claims.findIndex((claim) => claim.pattern === normalizedPattern);
  const entry = {
    pattern: normalizedPattern,
    requiredActions: normalizedActions,
    message: blockMessage || `Claim "${normalizedPattern}" requires evidence: ${normalizedActions.join(', ')}`,
    createdAt: Date.now(),
  };

  if (existingIndex >= 0) {
    custom.claims[existingIndex] = entry;
  } else {
    custom.claims.push(entry);
  }

  saveCustomClaimGates(custom);
  return entry;
}

function normalizeStringArray(value) {
  if (!Array.isArray(value)) return [];
  return Array.from(new Set(
    value
      .map((item) => String(item || '').trim())
      .filter(Boolean)
  ));
}

function normalizeGoalContract(goalContract) {
  if (!goalContract || typeof goalContract !== 'object' || Array.isArray(goalContract)) {
    return null;
  }

  const goal = String(goalContract.goal || '').trim();
  const doneWhen = normalizeStringArray(goalContract.doneWhen);
  const requiredActions = normalizeStringArray(goalContract.proveBy);
  const mustNotChange = normalizeStringArray(goalContract.mustNotChange);
  const handoff = {
    workerAgent: String(goalContract.workerAgent || '').trim() || null,
    reviewerAgent: String(goalContract.reviewerAgent || '').trim() || null,
    orchestratorAgent: String(goalContract.orchestratorAgent || '').trim() || null,
  };

  const matched = Boolean(
    goal ||
    doneWhen.length > 0 ||
    requiredActions.length > 0 ||
    mustNotChange.length > 0 ||
    handoff.workerAgent ||
    handoff.reviewerAgent ||
    handoff.orchestratorAgent
  );

  if (!matched) return null;

  return {
    goal: goal || null,
    doneWhen,
    requiredActions,
    mustNotChange,
    handoff,
  };
}

function evaluateGoalContract(goalContract, actions = loadSessionActions()) {
  const normalized = normalizeGoalContract(goalContract);
  if (!normalized) {
    return {
      matched: false,
      passed: true,
      goal: null,
      doneWhen: [],
      requiredActions: [],
      missingActions: [],
      mustNotChange: [],
      handoff: {
        workerAgent: null,
        reviewerAgent: null,
        orchestratorAgent: null,
      },
    };
  }

  const missingActions = normalized.requiredActions.filter((actionId) => !actions[actionId]);
  return {
    matched: true,
    passed: missingActions.length === 0,
    goal: normalized.goal,
    doneWhen: normalized.doneWhen,
    requiredActions: normalized.requiredActions,
    missingActions,
    mustNotChange: normalized.mustNotChange,
    handoff: normalized.handoff,
  };
}

function verifyClaimEvidence(claimText, options = {}) {
  const normalizedClaimText = String(claimText || '').trim();
  if (!normalizedClaimText) {
    throw new Error('claimText is required');
  }

  const config = loadClaimGates();
  const actions = loadSessionActions();
  const checks = [];

  for (const claim of config.claims) {
    let regex;
    try {
      regex = new RegExp(claim.pattern, 'i');
    } catch {
      continue;
    }
    if (!regex.test(normalizedClaimText)) continue;

    const missing = (claim.requiredActions || []).filter((actionId) => !actions[actionId]);
    checks.push({
      claim: claim.pattern,
      passed: missing.length === 0,
      missing,
      message: missing.length > 0 ? claim.message : 'All evidence present',
    });
  }

  const goalContract = evaluateGoalContract(options.goalContract, actions);
  if (goalContract.matched) {
    checks.push({
      claim: 'goal_contract',
      passed: goalContract.passed,
      missing: goalContract.missingActions,
      message: goalContract.passed
        ? 'Goal contract evidence present'
        : `Goal contract requires evidence: ${goalContract.missingActions.join(', ')}`,
      goalContract,
    });
  }

  // Universal factual claims (row counts, file lines/bytes/existence, version values)
  // recheck the configured source of truth. Fail-closed on mismatch or missing verifier.
  let universal = null;
  if (options.skipUniversal !== true) {
    try {
      const {
        evaluateUniversalClaimsAsGateChecks,
      } = require('./universal-claim-evaluator');
      universal = evaluateUniversalClaimsAsGateChecks(normalizedClaimText, {
        cwd: options.cwd,
        verifiers: options.verifiers,
        configPath: options.claimVerifiersPath,
        config: options.claimVerifiers,
        feedbackDir: options.feedbackDir,
        failUnconfigured: options.failUnconfigured,
      });
      for (const check of universal.checks) {
        checks.push(check);
      }
    } catch (error) {
      checks.push({
        claim: 'universal_evaluator',
        passed: false,
        missing: ['universal_claim_evaluator'],
        message: `Universal claim evaluator failed closed: ${error && error.message ? error.message : 'unknown error'}`,
      });
    }
  }

  return {
    verified: checks.length === 0 ? true : checks.every((check) => check.passed),
    checks,
    goalContract,
    universal,
  };
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Agent identity plane (Okta AI-identity checklist: shadow AI + lifecycle)
// ---------------------------------------------------------------------------

// Warn-dedup per process: one shadow/lifecycle warning per agent id, so the
// audit log records the finding without spamming every tool call.
const AGENT_IDENTITY_WARNED = new Set();

function resolveActingAgentId() {
  return process.env.THUMBGATE_SESSION_AGENT
    || process.env.THUMBGATE_AGENT_ID
    || null;
}

/**
 * Identity gate for the enforced evaluation path. Every attributed tool call
 * is recorded as an observation (the producer side of shadow-AI detection).
 * An observed-but-unregistered agent is a shadow agent: warn-only on every
 * mode — a strict-mode deny here would brick sessions on repos where nothing
 * registers agents yet. A registry-retired or disabled agent that keeps
 * acting is denied under THUMBGATE_STRICT_ENFORCEMENT=1 and warned otherwise:
 * retirement is an explicit operator action, so enforcing it cannot surprise
 * a healthy session. Fails open on any registry error — identity tracking
 * must never break the hook path.
 */
function evaluateAgentIdentityLifecycleGate(toolName, toolInput) {
  try {
    const agentId = resolveActingAgentId();
    if (!agentId) return null;
    const identityStore = require('./audit-trail');
    try {
      identityStore.recordObservedAgent(agentId);
    } catch {
      // Observation is best-effort.
    }
    const registryRow = identityStore.loadAgentRegistry()
      .filter((agent) => agent && agent.id === agentId)
      .pop();
    const strict = process.env.THUMBGATE_STRICT_ENFORCEMENT === '1';
    const lifecycleStatus = registryRow?.metadata?.lifecycleStatus;
    if (registryRow && (lifecycleStatus === 'retired' || lifecycleStatus === 'disabled')) {
      const message = `Agent identity "${agentId}" is ${lifecycleStatus} in the agent registry but is still acting. `
        + 'Re-activate it via registerAgent with lifecycleStatus "active", or stop the agent.';
      if (strict) {
        return { gate: 'agent-identity-lifecycle', decision: 'deny', message, severity: 'critical' };
      }
      if (!AGENT_IDENTITY_WARNED.has(`retired:${agentId}`)) {
        AGENT_IDENTITY_WARNED.add(`retired:${agentId}`);
        recordAuditEvent({
          toolName,
          toolInput,
          decision: 'warn',
          gateId: 'agent-identity-lifecycle',
          message,
          severity: 'high',
          source: 'gates-engine',
        });
      }
      return null;
    }
    if (!registryRow && !AGENT_IDENTITY_WARNED.has(`shadow:${agentId}`)) {
      AGENT_IDENTITY_WARNED.add(`shadow:${agentId}`);
      recordAuditEvent({
        toolName,
        toolInput,
        decision: 'warn',
        gateId: 'agent-identity-shadow',
        message: `Shadow agent: "${agentId}" is acting but has never been registered in the agent registry. `
          + 'Register it via registerAgent so identity, lifecycle, and audit attribution are explicit.',
        severity: 'medium',
        source: 'gates-engine',
      });
    }
    return null;
  } catch {
    return null;
  }
}

module.exports = {
  mergeAdvisories,
  secretPrintAdvisory,
  textWithoutInertForcePushMentions,
  DEFAULT_HARD_BLOCK_GATE_IDS,
  isNeverUnblockable,
  isGitOverrideGate,
  isDefaultHardBlock,
  isStrictEnforcement,
  thumbsDownBlockMode,
  thumbsDownBlocks,
  thumbsDownBlocksGate,
  gateBlocks,
  overriddenByOwner,
  evaluateSelfProtectHardFloor,
  recordWarnOnlyFire,
  isPlainHttpRead,
  isNotesOnlyWrite,
  expandShellVariables,
  formatNegativeLessonContext,
  evaluateUnconditionalHardFloor,
  compileGatePattern,
  evaluateAgentIdentityLifecycleGate,
  loadGatesConfig,
  loadState,
  saveState,
  loadConstraints,
  saveConstraints,
  setConstraint,
  loadGovernanceState,
  saveGovernanceState,
  setTaskScope,
  evaluateTaskScopeSystemGate,
  isTaskScopeExpired,
  TASK_SCOPE_LEASE_EXPIRED_GATE_ID,
  applyEnforcementPosture,
  resolveGovernanceMode,
  alignmentLayerForResult,
  buildTaskScopeViolation,
  setBranchGovernance,
  approveProtectedAction,
  approveProtectedActionFromAgent,
  isSelfProtectConfigPath,
  matchSelfProtectHardFloor,
  bashRunsGuardedThumbgateCommand,
  isQuietSentinelWarn,
  breakGlassEmergency,
  getScopeState,
  getBranchGovernanceState,
  isConditionSatisfied,
  satisfyLocation,
  satisfactionEvidenceError,
  satisfyCondition,
  loadStats,
  saveStats,
  recordStat,
  evaluateSecretGuard,
  evaluateSecurityScan,
  buildSecretGuardResult,
  buildReasoning,
  matchGate,
  gateForIntentMatch,
  isPrThreadCheckpointCommand,
  isProtectedBranchPush,
  unwrapCommandPayloads,
  matchesGate,
  evaluateGates,
  evaluateGatesAsync,
  evaluateBlockingFloor,
  evaluateDeclarativeBlocks,
  actionApprovalDigest,
  buildMatchSurfaces,
  extractAffectedFiles,
  extractGitMinusCPaths,
  resolveRepoRoot,
  governanceStatePath,
  currentScopeSessionId,
  isRemedyToolName,
  isCommandPositionPermissionChange,
  isGhApiPrCreateCommand,
  helperBypassActionKey,
  parseGitPathspec,
  canonicalizeGitCommand,
  canonicalizeCommandForGates,
  canonicalizeCommandPositions,
  patternMatchesCommand,
  isAutonomousRun,
  computeExecutableHash,
  formatOutput,
  lessonSessionId,
  finalizeFinancialAuthorization,
  isApprovalGatesEnabled,
  runHardFloor,
  run,
  runAsync,
  rememberDeniedCall,
  rememberAllowedShellCommand,
  trackAction,
  hasAction,
  listSessionActions,
  clearSessionActions,
  observeSwarmClaimResult,
  observeTeamsSendResult,
  evaluateRepeatedMistakeGates,
  setCrossReviewLookup,
  formatObserveStop,
  loadClaimGates,
  registerClaimGate,
  normalizeGoalContract,
  evaluateGoalContract,
  verifyClaimEvidence,
  DEFAULT_CONFIG_PATH,
  DEFAULT_CLAIM_GATES_PATH,
  STATE_PATH,
  CONSTRAINTS_PATH,
  STATS_PATH,
  SESSION_ACTIONS_PATH,
  CUSTOM_CLAIM_GATES_PATH,
  GOVERNANCE_STATE_PATH,
  TTL_MS,
  SESSION_ACTION_TTL_MS,
  PROTECTED_APPROVAL_TTL_MS,
  DEFAULT_PROTECTED_FILE_GLOBS,
  buildBehavioralContext,
  buildRecentCorrectiveActionsContext,
  combineWithSessionDedupe,
  buildRelevantLessonContext,
  buildRelevantLessonContextAsync,
  extractActionContext,
  extractAvoidanceAdvice,
  mergeContextStrings,
  buildReminderOutput,
  isHighRiskAction,
  collectBoostedRiskTags,
  isBoostedRiskHigh,
  riskTagMatchesAction,
  evaluateBoostedRiskTagGuard,
  registerPrThreadResolutionClaimGate,
  evaluatePendingPrThreadResolutionGate,
  checkPrDormantForBranch,
  resolveGhBinaryForPrCheck,
  isReadOnlyObservabilityTool,
  getLocalOnlyScopeSources,
  isRemoteSideEffectCommand,
  evaluateLocalOnlyRemoteSideEffectGate,
  recordHelperScriptWrite,
  evaluateStatefulHelperBypassGate,
  isStandaloneHelpFlag,
  evaluateStealthMemoryInjection,
  isAgentHookSettingsFile,
  isBreakGlassSettingsRecoveryAction,
  PR_THREAD_RESOLUTION_ACTION,
  HELPER_BYPASS_ACTION,
  buildBlockActionProCta,
  effectiveCommandCwd,
  effectiveCallCwd,
  resolveToolCallCwd,
  resolveRepoRoot,
  tokenizeSingleSimpleCommand,
  isSafeFeatureForceWithLeasePush,
};

// ---------------------------------------------------------------------------
// CLI: reads PreToolUse hook JSON from stdin
// ---------------------------------------------------------------------------

if (require.main === module) {
  let data = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { data += chunk; });
  process.stdin.on('end', async () => {
    try {
      const input = JSON.parse(data);
      const output = await runAsync(input);
      process.stdout.write(output + '\n');
      process.exit(0);
    } catch (err) {
      process.stderr.write(`gates-engine error: ${err.message}\n`);
      process.stdout.write(JSON.stringify({}) + '\n');
      process.exit(0);
    }
  });
}

for (const key of ['STATE_PATH', 'CONSTRAINTS_PATH', 'STATS_PATH', 'SESSION_ACTIONS_PATH', 'CUSTOM_CLAIM_GATES_PATH', 'GOVERNANCE_STATE_PATH']) {
  let legacyPath = module.exports[key];
  Object.defineProperty(module.exports, key, {
    enumerable: true,
    get() { return scopedStatePath(legacyPath); },
    set(value) {
      if (tenantDataScope()) throw new Error('Tenant scope cannot replace shared state paths');
      legacyPath = value;
    },
  });
}
