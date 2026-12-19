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
// What an agent tells the person when a hard block must be crossed. ThumbGate's hooks only watch the agent's tool
// calls, so a command the person runs themselves is theirs to decide and is not an agent override.
const HUMAN_ROUTE = 'If it truly must run as written, STOP and tell the person the branch, the SHA you expect on the remote and why. '
  + 'The person runs the command in their own terminal (in Claude Code they type ! before it); for a rewrite of their own branch, '
  + 'an explicit lease: --force-with-lease=<branch>:<expected-sha>. An agent cannot approve it, and ThumbGate will not unblock it for an agent.';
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

const HELP_TEXT = 'Usage: thumbgate unblock [list|--all|--days N|--json|--help] | <gate> [--dry-run] --reason "..." [--ttl 1h] | holds | --revoke <gate> | secret-path <file> --reason "..."';

// Why a gate can't be unblocked, or null when it can.
function refusalFor(gateId) {
  const id = String(gateId || '').trim();
  const engine = gatesEngine();
  let catastrophicBaseline = false;
  try { catastrophicBaseline = require('./security-baseline').isCatastrophicBaselineGate(id); } catch { /* optional */ }
  if (engine.isNeverUnblockable(id) || catastrophicBaseline) {
    return `${id} is a hard block (catastrophic commands, secrets, money, outbound sends, killing the guard). `
      + 'It is never unblocked. Change the command so it no longer matches: narrow the path, drop --force, '
      + 'push a new commit or a new branch name, or move the secret out of the command. ' + HUMAN_ROUTE;
  }
  if (adminOverride.isSelfProtectGate(id) || /secret|exfil|canary/i.test(id)) {
    return `${id} protects secrets or ThumbGate itself and is never unblocked from the CLI. ${HUMAN_ROUTE}`;
  }
  return null;
}

function feedbackDirFor(cwd, feedbackDir) {
  if (feedbackDir) return feedbackDir;
  const { resolveFeedbackDir } = require('./feedback-paths');
  return resolveFeedbackDir({ cwd: cwd || process.cwd() });
}

// What is refusing calls right now, so an agent can fix it in one step.
function unblockStatus({ cwd, feedbackDir, env = process.env, all = false, days = 7, now = new Date() } = {}) {
  const engine = gatesEngine();
  let holds = { holdsOff: false, holds: [] };
  try { holds = require('./send-gate').listHolds({ feedbackDir: feedbackDirFor(cwd, feedbackDir) }); } catch { /* no project store yet */ }
  const windowDays = all ? null : Math.max(1, Number(days) || 7);
  const cutoffMs = all ? 0 : now.getTime() - windowDays * 86400000;
  const combined = { ...((() => { try { return require('./block-log').summarizeBlocks({ env, days: windowDays || 7, all, now }).byGate; } catch { return {}; } })()) };
  for (const b of (() => { try { return adminOverride.dashboard.readRecentBlocks(env); } catch { return []; } })()) {
    const ts = b && b.gate ? Date.parse(b.at) : NaN;
    if (!b || !b.gate || (!all && Number.isFinite(ts) && ts < cutoffMs)) continue;
    const prev = combined[b.gate] || { blocked: 0, lastCommand: '', lastBlockedAt: '' };
    if (prev.blocked === 0) prev.blocked = 1;
    const safe = adminOverride.dashboard.redactPreview(b.shown || b.command || '', 120).replace(/\s+/g, ' ').trim();
    const cmd = b.tool && safe && !safe.startsWith(`${b.tool}: `) ? `${b.tool}: ${safe}` : safe;
    if (!prev.lastCommand || (Number.isFinite(ts) && (!prev.lastBlockedAt || ts > Date.parse(prev.lastBlockedAt)))) {
      prev.lastCommand = cmd;
      prev.lastBlockedAt = b.at || prev.lastBlockedAt;
    }
    combined[b.gate] = prev;
  }
  if (all) {
    for (const [gate, b] of Object.entries(((() => { try { return engine.loadStats().byGate; } catch { return {}; } })()) || {})) {
      if (!b || !(b.blocked > 0)) continue;
      const prev = combined[gate] || { blocked: 0, lastCommand: '', lastBlockedAt: '' };
      prev.blocked = Math.max(prev.blocked, b.blocked);
      combined[gate] = prev;
    }
  }
  const blockedGates = Object.entries(combined)
    .filter(([, b]) => (b && b.blocked) > 0)
    .map(([gate, b]) => ({
      gate, blocked: b.blocked, hard: engine.isNeverUnblockable(gate) || Boolean(refusalFor(gate)),
      ...(b.lastCommand ? { lastCommand: b.lastCommand } : {}), ...(b.lastBlockedAt ? { lastBlockedAt: b.lastBlockedAt } : {}),
    }))
    .sort((a, b) => b.blocked - a.blocked).slice(0, 10);
  const overrides = typeof adminOverride.listAllActiveGrants === 'function' ? adminOverride.listAllActiveGrants(env, now.getTime()) : adminOverride.listActiveOverrides();
  return {
    strict: engine.isStrictEnforcement(env),
    hardBlockGates: String(env.THUMBGATE_HARD_BLOCK_GATES || '').split(',').map((s) => s.trim()).filter(Boolean),
    holdsOff: Boolean(holds.holdsOff), holds: holds.holds || [], windowDays, allTime: Boolean(all), overrides, blockedGates,
  };
}

function unblockGate({ gateId, reason, by, ttl, cwd, feedbackDir, file } = {}) {
  const id = String(gateId || '').trim();
  if (!id) return { ok: false, error: 'Name the gate to unblock. Run `npx thumbgate unblock` to see which one fired.' };
  if (ttl !== undefined && ttl !== null && parseTtl(ttl) === undefined) {
    return { ok: false, error: `Cannot read --ttl "${ttl}". Use a number with m, h or d, for example 30m or 2h (default 1h, 24h at most).` };
  }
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
  // A team rule overridden here is reported to the team's audit history (best effort, detached, never blocks).
  if (result.ok && /^team-tr_[0-9a-f]{16}$/.test(id)) {
    try { require('./team-rules').reportOverrideDetached(id.slice('team-'.length), reason); } catch { /* the override already stands */ }
  }
  return result.ok ? { ok: true, kind: 'override', grant: result.grant } : result;
}

function formatStatus(status) {
  const lines = [
    `Strict mode: ${status.strict ? 'ON (every gate blocks)' : 'off (only the default hard blocks refuse a call)'}`,
    ...(status.hardBlockGates.length ? [`THUMBGATE_HARD_BLOCK_GATES: ${status.hardBlockGates.join(', ')}`] : []),
    `Thumbs-down holds: ${status.holdsOff ? 'off' : `${status.holds.length} active (they warn, they do not block)`}`,
  ];
  if (status.overrides.length) {
    lines.push('Active overrides:');
    for (const g of status.overrides) lines.push(`  - ${g.gateId} [${g.source || g.kind || 'cli'}] ${g.expiresAt ? `until ${g.expiresAt}` : 'no expiry'} (${g.grantedBy || g.source || 'cli'}: ${g.reason || 'active'})`);
  }
  const win = status.allTime ? 'all time' : `last ${status.windowDays || 7} days`;
  if (status.blockedGates.length) {
    lines.push(`Gates that have refused calls (${win}):`);
    for (const g of status.blockedGates) {
      lines.push(`  - ${g.gate}: ${g.blocked}${g.hard ? '  (hard block, change the command instead)' : `  → npx thumbgate unblock ${g.gate} --reason "<why>"`}`);
      if (g.lastCommand) lines.push(`    last refused: ${g.lastCommand}`);
    }
  } else lines.push(`Gates that have refused calls (${win}): none${status.allTime ? '' : ' (pass --all for all-time totals)'}`);
  if (status.holds.length) lines.push('Release the holds: npx thumbgate unblock holds');
  return lines.join('\n');
}

function runCli(argv = [], opts = {}) {
  const { cwd = process.cwd(), log = console.log, error = console.error, env = process.env } = opts;
  const args = { _: [] };
  const boolFlags = new Set(['help', 'all', 'json', 'dry-run']);
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '-h') args.help = true;
    else if (a.startsWith('--')) {
      const [k, inline] = a.slice(2).split('=');
      const next = argv[i + 1];
      if (inline !== undefined) args[k] = inline;
      else if (!boolFlags.has(k) && next !== undefined && next !== '-h' && !next.startsWith('--')) { args[k] = next; i += 1; }
      else args[k] = true;
    } else args._.push(a);
  }
  if (args.help) { log(HELP_TEXT); return 0; }
  const gateId = args._[0];
  const isList = !gateId || String(gateId).toLowerCase() === 'list';
  if (args['dry-run']) {
    if (isList && !args.revoke) {
      const status = unblockStatus({ cwd, env, all: Boolean(args.all), days: args.days ? Number(args.days) : 7 });
      log(args.json ? JSON.stringify({ dryRun: true, ...status }, null, 2) : formatStatus(status));
      return 0;
    }
    const targetGate = String(args.revoke || gateId || '').trim();
    if (args.ttl !== undefined && args.ttl !== null && parseTtl(args.ttl) === undefined) { error(`Cannot read --ttl "${args.ttl}". Use a number with m, h or d, for example 30m or 2h (default 1h, 24h at most).`); return 1; }
    if (HOLD_ALIASES.has(targetGate.toLowerCase())) { log('Dry run: thumbs-down holds are released by the person ("go ahead" in chat or `!npx thumbgate holds release`). No changes made.'); return 0; }
    const refusal = refusalFor(targetGate);
    if (refusal) { error(refusal); return 2; }
    const ttlLabel = args.ttl ? String(args.ttl) : '1h';
    const why = String(args.reason || '<reason>');
    log(`Dry run: ${targetGate} is overridable (not a hard block). No state changed.\nAsk the person to say in chat: override ${targetGate} for ${ttlLabel}: ${why}\nOr run in their terminal: !npx thumbgate unblock ${targetGate} --reason "${why}" --ttl ${ttlLabel}`);
    return 0;
  }
  if (args.revoke) {
    const target = String(args.revoke);
    const rCli = adminOverride.revokeOverride(target, args.by || env.USER || 'owner');
    const rDash = adminOverride.dashboard.enableRule({ gateId: target, env });
    if (!rCli.ok && !rDash.ok) { error(rCli.error); return 1; }
    log(`Override for ${target} revoked.`);
    return 0;
  }
  if (isList) {
    const status = unblockStatus({ cwd, env, all: Boolean(args.all), days: args.days ? Number(args.days) : 7 });
    log(args.json ? JSON.stringify(status, null, 2) : formatStatus(status));
    return 0;
  }
  // A thumbs-down hold is the person's own objection: only the person releases it (their terminal, the dashboard, or a go-ahead in chat).
  if (HOLD_ALIASES.has(String(gateId).trim().toLowerCase()) && !opts.asPerson
    && require('./person-approval').shellCallerLooksLikeAgent(env, process.stdin, process.stdout)) {
    error('A thumbs-down hold is the person\'s to release. Tell the person which step is held and ask them to say "go ahead" in chat, or to run `npx thumbgate holds release` in their own terminal.');
    return 2;
  }
  // #6342: relaxing a gate is the person's call. A caller with no terminal or an agent-runtime marker (an agent's
  // Bash tool) is refused; the hook also denies the command itself (tg-sec-agent-self-unblock). A person scripting it
  // on purpose sets THUMBGATE_UNBLOCK_AS_PERSON=1 in their own shell.
  if (!opts.asPerson && env.THUMBGATE_UNBLOCK_AS_PERSON !== '1' && !refusalFor(gateId)
    && require('./person-approval').shellCallerLooksLikeAgent(env, process.stdin, process.stdout)) {
    error(`Only the person can unblock ${gateId}. Tell them which step is blocked and why; they can say "admin override, go ahead" or "override ${gateId} for 1h: <reason>" in chat, run \`!npx thumbgate unblock ${gateId} --reason "..."\` in their own terminal, or use \`thumbgate dashboard --open\`.`);
    return 2;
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
