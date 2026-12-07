'use strict';

/**
 * unblock.js: one command for an owner (or an agent acting for one) to get past a ThumbGate block.
 *
 *   thumbgate unblock                          what is blocking right now, and the exact command to clear it
 *   thumbgate unblock <gate> --reason "..."    a time-boxed, audited override for that one gate
 *   thumbgate unblock holds                    release the thumbs-down holds
 *   thumbgate unblock --revoke <gate>          end an override early
 *   thumbgate unblock secret-path <file> --reason "..."   mark today's flagged lines in one file as a secret-scan false positive
 *
 * Since 1 Dec 2026 only the default hard blocks refuse a call by default (catastrophic commands, secrets,
 * attempts to kill the guard). Those are never unblocked here: change the command instead. Everything else
 * warns unless strict mode or THUMBGATE_HARD_BLOCK_GATES turned it back on, and that is what an override undoes.
 */

const adminOverride = require('./admin-override');

const HOLD_ALIASES = new Set(['holds', 'hold', 'thumbs-down', 'thumbs-down-hold', 'send-hold']);
const TTL_RE = /^(\d+(?:\.\d+)?)\s*(m|min|h|hr|d)?$/i;

function gatesEngine() {
  return require('./gates-engine');
}

function parseTtl(value) {
  if (value === undefined || value === null || value === true || value === '') return undefined;
  const match = TTL_RE.exec(String(value).trim());
  if (!match) return undefined;
  const n = Number(match[1]);
  const unit = (match[2] || 'h').toLowerCase();
  const ms = unit.startsWith('m') ? n * 60_000 : unit === 'd' ? n * 86_400_000 : n * 3_600_000;
  return Math.round(ms);
}

// Why a gate can't be unblocked, or null when it can.
function refusalFor(gateId) {
  const id = String(gateId || '').trim();
  if (require('./protected-approve').isPathApprovable(id)) {
    return `${id} protects ThumbGate's own config and hooks, so it is not unblocked as a whole gate. Only the person can approve `
      + 'the one file, for 1 hour: type  approve <file> — <why>  in chat, run  npx thumbgate approve <file> --reason "<why>"  in a terminal, '
      + 'or use the dashboard (npx thumbgate dashboard --open).';
  }
  const engine = gatesEngine();
  if (engine.isNeverUnblockable(id)) {
    return `${id} is a hard block (catastrophic commands, secrets, money, outbound sends, killing the guard). `
      + 'It is never unblocked. Change the command so it no longer matches: narrow the path, drop --force, '
      + 'use --force-with-lease on your own branch, or move the secret out of the command.';
  }
  if (adminOverride.isSelfProtectGate(id) || /secret|exfil|canary/i.test(id)) {
    return `${id} protects secrets or ThumbGate itself and is never unblocked from the CLI.`;
  }
  return null;
}

function feedbackDirFor(cwd, feedbackDir) {
  if (feedbackDir) return feedbackDir;
  const { resolveFeedbackDir } = require('./feedback-paths');
  return resolveFeedbackDir({ cwd: cwd || process.cwd() });
}

// What is refusing calls right now, so an agent can fix it in one step.
function unblockStatus({ cwd, feedbackDir, env = process.env } = {}) {
  const engine = gatesEngine();
  const sendGate = require('./send-gate');
  let holds = { holdsOff: false, holds: [] };
  try { holds = sendGate.listHolds({ feedbackDir: feedbackDirFor(cwd, feedbackDir) }); } catch { /* no project store yet */ }
  const stats = (() => { try { return engine.loadStats(); } catch { return { byGate: {} }; } })();
  const blockedGates = Object.entries(stats.byGate || {})
    .filter(([, b]) => (b && b.blocked) > 0)
    .map(([gate, b]) => ({ gate, blocked: b.blocked, hard: engine.isNeverUnblockable(gate) || Boolean(refusalFor(gate)), pathApprovable: require('./protected-approve').isPathApprovable(gate) }))
    .sort((a, b) => b.blocked - a.blocked)
    .slice(0, 10);
  return {
    strict: engine.isStrictEnforcement(env),
    hardBlockGates: String(env.THUMBGATE_HARD_BLOCK_GATES || '').split(',').map((s) => s.trim()).filter(Boolean),
    holdsOff: Boolean(holds.holdsOff),
    holds: holds.holds || [],
    overrides: adminOverride.listActiveOverrides(),
    protectedApprovals: require('./protected-approve').listActive(),
    blockedGates,
  };
}

function unblockGate({ gateId, reason, by, ttl, cwd, feedbackDir, file } = {}) {
  const id = String(gateId || '').trim();
  if (!id) return { ok: false, error: 'Name the gate to unblock. Run `npx thumbgate unblock` to see which one fired.' };
  // A secret-scan false positive: pin the flagged lines of one file as safe (never a whole gate, never a private key).
  if (id === 'secret-path') return require('./secret-allow').allowSecretPath({ file, reason, by, cwd });
  if (HOLD_ALIASES.has(id.toLowerCase())) {
    const released = require('./send-gate').releaseHolds({ feedbackDir: feedbackDirFor(cwd, feedbackDir), by: by || 'unblock' });
    return { ok: true, kind: 'holds', released };
  }
  const refusal = refusalFor(id);
  if (refusal) return { ok: false, refused: true, error: refusal };
  const result = adminOverride.grantOverride({
    gateId: id,
    grantedBy: by || process.env.USER || 'owner',
    reason: reason || '',
    ttlMs: parseTtl(ttl),
  });
  return result.ok ? { ok: true, kind: 'override', grant: result.grant } : result;
}

function formatStatus(status) {
  const lines = [];
  lines.push(`Strict mode: ${status.strict ? 'ON (every gate blocks)' : 'off (only the default hard blocks refuse a call)'}`);
  if (status.hardBlockGates.length) lines.push(`THUMBGATE_HARD_BLOCK_GATES: ${status.hardBlockGates.join(', ')}`);
  lines.push(`Thumbs-down holds: ${status.holdsOff ? 'off' : `${status.holds.length} active (they warn, they do not block)`}`);
  if (status.overrides.length) {
    lines.push('Active overrides:');
    for (const g of status.overrides) lines.push(`  - ${g.gateId} until ${g.expiresAt} (${g.grantedBy}: ${g.reason})`);
  }
  if (status.blockedGates.length) {
    lines.push('Gates that have refused calls:');
    for (const g of status.blockedGates) {
      lines.push(`  - ${g.gate}: ${g.blocked}${g.pathApprovable ? '  → only you can approve one file: npx thumbgate approve <file> --reason "<why>"' : g.hard ? '  (hard block, change the command instead)' : `  → npx thumbgate unblock ${g.gate} --reason "<why>"`}`);
    }
  }
  for (const a of status.protectedApprovals || []) lines.push(`Approved by you: ${a.pathGlobs.join(', ')} until ${a.expiresAt}`);
  if (status.holds.length) lines.push('Release the holds: npx thumbgate unblock holds');
  return lines.join('\n');
}

function runCli(argv = [], { cwd = process.cwd(), log = console.log, error = console.error } = {}) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const [k, inline] = a.slice(2).split('=');
      const next = argv[i + 1];
      if (inline !== undefined) args[k] = inline;
      else if (next !== undefined && !next.startsWith('--')) { args[k] = next; i += 1; } else args[k] = true;
    } else args._.push(a);
  }
  if (args.revoke) {
    const r = adminOverride.revokeOverride(String(args.revoke), args.by || process.env.USER || 'owner');
    if (!r.ok) { error(r.error); return 1; }
    log(`Override for ${args.revoke} revoked.`);
    return 0;
  }
  const gateId = args._[0];
  if (!gateId) {
    const status = unblockStatus({ cwd });
    log(args.json ? JSON.stringify(status, null, 2) : formatStatus(status));
    return 0;
  }
  const result = unblockGate({ gateId, reason: args.reason, by: args.by, ttl: args.ttl, cwd, file: args._[1] });
  if (!result.ok) { error(result.error); return result.refused ? 2 : 1; }
  if (result.kind === 'secret-path') log(`${result.entry.path}: ${result.entry.fingerprints.length} flagged line(s) marked safe (${result.entry.labels.join(', ')}). A new or changed line in that file is still scanned. Retry the commit.`);
  else if (result.kind === 'holds') log(`${result.released} thumbs-down hold(s) released.`);
  else log(`${result.grant.gateId} now warns instead of blocking until ${result.grant.expiresAt}. Recorded in the audit log. Retry the call.`);
  return 0;
}

module.exports = { unblockStatus, unblockGate, refusalFor, formatStatus, parseTtl, runCli, HOLD_ALIASES };

if (require.main === module) process.exitCode = runCli(process.argv.slice(2));
