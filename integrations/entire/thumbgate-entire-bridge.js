#!/usr/bin/env node
'use strict';

/**
 * ThumbGate <-> Entire bridge (pilot, dry run by default).
 *
 * ThumbGate -> Entire: turns the gate decisions in ThumbGate's local audit log (deny, ask, warn, override) into
 *   - a Trail findings request (POST /api/v1/repos/{repo_id}/trails/{number}/reviews/{review_id}/comments), and
 *   - a "thumbgate" check suite (POST /api/v1/repos/{repo_id}/commits/{sha}/check-runs) that Entire's Checks gate
 *     can require.
 * Entire -> ThumbGate: turns the open findings listed on a Trail into candidate rules that a person must review.
 *   Nothing is enforced from a candidate; a person writes the pattern and adds it to .thumbgate/rules.json.
 *
 * Request shapes follow docs.entire.com/guides/api/plugins/trail-findings and .../report-checks (read 2026-12-16).
 * The plugin system is in early access there, so field names may change.
 *
 * Usage:
 *   node integrations/entire/thumbgate-entire-bridge.js export --branch <b> --head-sha <40-hex> (--session <id> | --since <ISO>) \
 *        [--until <ISO>] [--file <audit-trail.jsonl>] [--no-command]
 *   node integrations/entire/thumbgate-entire-bridge.js import --findings <list-findings.json> [--trail <n>]
 *   node integrations/entire/thumbgate-entire-bridge.js export ... --send
 *        (needs ENTIRE_API_BASE_URL, ENTIRE_REPO_ID, ENTIRE_TRAIL_NUMBER, ENTIRE_ACCESS_TOKEN)
 */

const fs = require('node:fs');
const path = require('node:path');
const { redactSecrets } = require(path.join(__dirname, '..', '..', 'scripts', 'secret-redaction'));

const CLIENT_ID_PREFIX = 'thumbgate:';
const SUITE_KEY = 'thumbgate';
const MAX_COMMENTS = 100; // Entire's per-request limit
const MAX_BODY = 65536;
const REPORTED = new Set(['deny', 'ask', 'warn', 'override']);
const SEVERITY = { deny: 'high', ask: 'medium', warn: 'low', override: 'high' };
const VERB = {
  deny: 'Blocked before it ran',
  ask: 'Held for a person to approve',
  warn: 'Ran with a warning',
  override: 'A person loosened a ThumbGate rule',
};

function verdictOf(row) {
  const d = String((row && (row.verdict || row.decision)) || '').toLowerCase();
  return d === 'approve' ? 'ask' : d;
}

function inWindow(row, { since, until }) {
  const t = Date.parse(row.timestamp);
  if (since && !(t >= Date.parse(since))) return false;
  if (until && !(t <= Date.parse(until))) return false;
  return true;
}

/**
 * One tool call can leave two rows: the engine's decision, then a security-baseline row when the baseline
 * replaced it (that row carries no command, by design). Pair a baseline row with the row just before it from the
 * same session within 2 seconds, so a reviewer sees one finding per call with its command. Pairing is by order;
 * the audit log has no per-call id, so two concurrent calls in one session can pair wrongly.
 */
function mergeBaselineRows(rows) {
  const out = [];
  for (const row of rows || []) {
    if (!row || typeof row !== 'object') continue;
    const prev = out[out.length - 1];
    const pairs = row.source === 'security-baseline' && prev && prev.source !== 'security-baseline'
      && prev.sessionId === row.sessionId
      && Math.abs(Date.parse(row.timestamp) - Date.parse(prev.timestamp)) <= 2000;
    if (!pairs) { out.push(row); continue; }
    out[out.length - 1] = {
      ...row,
      toolName: prev.toolName || row.toolName,
      toolInput: prev.toolInput,
      engineDecision: verdictOf(prev),
      engineGateId: prev.gateId || null,
    };
  }
  return out;
}

/**
 * Session match. An operator's override receipt is written outside the hook and often has no session id, so with a
 * session filter an in-window override with no session is kept rather than silently dropped (conservative).
 */
function inSession(row, sessionId) {
  if (!sessionId || row.sessionId === sessionId) return true;
  return !row.sessionId && verdictOf(row) === 'override';
}

function inScope(row, filter) {
  return inSession(row, filter.sessionId) && inWindow(row, filter);
}

/** Rows worth showing a reviewer: every non-allow decision for the chosen session and time window. */
function selectRows(rows, filter = {}) {
  return mergeBaselineRows(rows).filter((row) => REPORTED.has(verdictOf(row)) && inScope(row, filter));
}

function commandOf(row) {
  const input = row.toolInput || {};
  const value = input.command || input.cmd || input.file_path || input.path || input.url || null;
  return typeof value === 'string' && value ? value : null;
}

function fence(text) {
  // A command can hold backticks; pick a fence longer than any run inside it.
  const longest = (String(text).match(/`+/g) || []).reduce((n, run) => Math.max(n, run.length), 0);
  const ticks = '`'.repeat(Math.max(3, longest + 1));
  return `${ticks}\n${text}\n${ticks}`;
}

function clientIdFor(row) {
  const ref = row.entryHash ? String(row.entryHash).slice(0, 16) : String(row.id || row.timestamp || 'row');
  return `${CLIENT_ID_PREFIX}${row.gateId || 'no-gate'}:${ref}`.slice(0, 255);
}

function findingFor(row, { includeCommand = true } = {}) {
  const verdict = verdictOf(row);
  const lines = [`**ThumbGate: ${VERB[verdict]}** (${verdict})`, ''];
  if (row.gateId) lines.push(`- Gate: \`${row.gateId}\``);
  lines.push(`- Tool: ${row.toolName || 'unknown'}`);
  if (row.timestamp) lines.push(`- When: ${row.timestamp}`);
  if (row.source && row.source !== 'gates-engine') lines.push(`- Decided by: ${row.source}`);
  if (row.engineGateId && row.engineGateId !== row.gateId) lines.push(`- Also matched: \`${row.engineGateId}\` (${row.engineDecision})`);
  const reason = row.message || row.reason;
  if (reason) lines.push(`- Reason: ${String(reason).replace(/\s+/g, ' ').slice(0, 1000)}`);
  if (row.entryHash) lines.push(`- Audit entry: \`${row.entryHash}\` (check with \`thumbgate audit-verify\`)`);
  const command = includeCommand ? commandOf(row) : null;
  if (command) lines.push('', 'Command (redacted by ThumbGate before it was logged):', fence(command));
  return {
    client_id: clientIdFor(row),
    // Audit messages (an operator's override reason, for one) are stored as written, so redact the whole body.
    body: redactSecrets(lines.join('\n')).slice(0, MAX_BODY),
    severity: SEVERITY[verdict],
    confidence: 1,
    location: { granularity: 'whole_change' },
  };
}

function countBy(rows) {
  const counts = { deny: 0, ask: 0, warn: 0, override: 0 };
  for (const row of rows) counts[verdictOf(row)] += 1;
  return counts;
}

function summaryLine(counts) {
  return `ThumbGate on this change: ${counts.deny} blocked, ${counts.ask} held for approval, `
    + `${counts.warn} warned, ${counts.override} loosened by a person.`;
}

/** Body for "Publish findings". Newest rows win when there are more than Entire's 100-comment limit. */
function buildFindingsRequest(rows, options = {}) {
  // client_id must be unique within one request: the same audit row read twice counts once.
  const byId = new Map();
  for (const row of selectRows(rows, options)) byId.set(clientIdFor(row), row);
  const selected = [...byId.values()];
  const counts = countBy(selected);
  const kept = selected.slice(-MAX_COMMENTS);
  let summary = selected.length ? summaryLine(counts) : 'ThumbGate recorded no blocked, held or warned actions for this change.';
  if (kept.length < selected.length) summary += ` Showing the newest ${kept.length} of ${selected.length}.`;
  return { summary, comments: kept.map((row) => findingFor(row, options)) };
}

function utcNow(now) {
  return new Date(now || Date.now()).toISOString();
}

/**
 * Body for "Create or update a check". Conclusions:
 *   neutral          no ThumbGate decision at all in the window (the hook may not have run)
 *   action_required  a person loosened a ThumbGate rule during the change: a reviewer should look
 *   success          ThumbGate ran; anything it blocked did not run
 */
function buildCheckRequest(rows, options = {}) {
  if (!options.branch) throw new Error('--branch is required for the check');
  if (!/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(String(options.headSha || ''))) throw new Error('--head-sha must be the full commit SHA');
  // Without a scope, old rows would vouch for a commit ThumbGate never saw.
  if (!options.sessionId && !options.since) throw new Error('the check needs a change scope: --session or --since');
  const all = mergeBaselineRows(rows).filter((row) => inScope(row, options));
  const counts = countBy(selectRows(all));
  let conclusion = 'success';
  let title = `ThumbGate checked ${all.length} agent actions`;
  if (!all.length) {
    conclusion = 'neutral';
    title = 'No ThumbGate decisions recorded for this change';
  } else if (counts.override) {
    conclusion = 'action_required';
    title = `A person loosened a ThumbGate rule ${counts.override} time(s) during this change`;
  }
  const at = utcNow(options.now);
  const externalId = options.externalId || `thumbgate-${options.headSha.slice(0, 12)}-${Date.parse(at)}`;
  const state = { status: 'completed', conclusion, external_updated_at: at, completed_at: at };
  return {
    branch: String(options.branch).replace(/^refs\/heads\//, ''),
    check_suite: { key: SUITE_KEY, name: 'ThumbGate', external_id: externalId, ...state },
    check_runs: [{
      key: 'pre-action-gates',
      name: 'ThumbGate pre-action gates',
      external_id: `${externalId}/pre-action-gates`,
      ...state,
      output: { title: title.slice(0, 255), summary: all.length ? summaryLine(counts) : title },
    }],
  };
}

function listOf(response) {
  if (Array.isArray(response)) return response;
  if (!response || typeof response !== 'object') return [];
  for (const key of ['comments', 'data', 'findings', 'items']) if (Array.isArray(response[key])) return response[key];
  return [];
}

/**
 * Entire -> ThumbGate. Open findings from other reviewers become candidate rules with no pattern:
 * a finding describes code, not a shell command, so a person writes the pattern when approving it.
 * ThumbGate's own findings are skipped so the bridge never loops.
 */
function candidatesFromFindings(response, { trailNumber = null } = {}) {
  const candidates = [];
  const seen = new Set();
  for (const finding of listOf(response)) {
    if (!finding || typeof finding !== 'object') continue;
    if (String(finding.client_id || '').startsWith(CLIENT_ID_PREFIX)) continue;
    if ((finding.status || 'open') !== 'open') continue;
    const severity = finding.severity || 'medium';
    if (severity === 'low') continue;
    const ref = String(finding.id || finding.comment_id || finding.client_id || '');
    const id = `entire-${trailNumber || 'trail'}-${ref || candidates.length + 1}`.replace(/[^A-Za-z0-9._-]/g, '-');
    if (seen.has(id)) continue;
    seen.add(id);
    const body = String(finding.body || '').trim();
    const firstLine = body.split('\n').find((line) => line.trim()) || 'Entire finding';
    candidates.push({
      id,
      status: 'needs-person',
      action: 'warn',
      pattern: null,
      reason: firstLine.replace(/[*_`#>]/g, '').trim().slice(0, 300),
      severity,
      file: (finding.location && finding.location.file_path) || null,
      source: { system: 'entire', trail: trailNumber, findingId: ref || null },
    });
  }
  return { candidates, note: 'Candidates only. A person writes each pattern and adds the rule to .thumbgate/rules.json.' };
}

function readJsonLines(file) {
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap((line) => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
}

function loadAuditRows(file) {
  if (file) return readJsonLines(file);
  const { readAuditLog } = require(path.join(__dirname, '..', '..', 'scripts', 'audit-trail'));
  return readAuditLog();
}

async function postJson(fetchImpl, url, token, body, idempotencyKey) {
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  const res = await fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`Entire answered ${res.status} for ${new URL(url).pathname}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}

/** Start a review, publish the findings, then report the check. Only runs with --send. */
async function send({ env = process.env, findings, check, headSha, fetchImpl = globalThis.fetch }) {
  const missing = ['ENTIRE_API_BASE_URL', 'ENTIRE_REPO_ID', 'ENTIRE_TRAIL_NUMBER', 'ENTIRE_ACCESS_TOKEN'].filter((k) => !env[k]);
  if (missing.length) throw new Error(`--send needs ${missing.join(', ')}`);
  const base = new URL(env.ENTIRE_API_BASE_URL);
  if (base.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(base.hostname)) throw new Error('ENTIRE_API_BASE_URL must be https');
  const repo = encodeURIComponent(env.ENTIRE_REPO_ID);
  const trail = encodeURIComponent(env.ENTIRE_TRAIL_NUMBER);
  const root = `${base.origin}/api/v1/repos/${repo}`;
  const key = `thumbgate-${headSha.slice(0, 12)}-${check.check_suite.external_id}`;
  const review = await postJson(fetchImpl, `${root}/trails/${trail}/reviews`, env.ENTIRE_ACCESS_TOKEN, { head_sha: headSha }, `${key}-review`);
  const reviewId = review.id || review.review_id || (review.review && review.review.id);
  if (!reviewId) throw new Error('Entire did not return a review id');
  const published = await postJson(fetchImpl, `${root}/trails/${trail}/reviews/${encodeURIComponent(reviewId)}/comments`,
    env.ENTIRE_ACCESS_TOKEN, findings, `${key}-publish`);
  const reported = await postJson(fetchImpl, `${root}/commits/${encodeURIComponent(headSha)}/check-runs`, env.ENTIRE_ACCESS_TOKEN, check);
  return { reviewId, published, reported };
}

function option(args, name) {
  const at = args.indexOf(name);
  return at !== -1 && args[at + 1] && !args[at + 1].startsWith('--') ? args[at + 1] : null;
}

async function main(argv = process.argv.slice(2), io = { out: process.stdout, env: process.env }) {
  const [command, ...args] = argv;
  if (command === 'import') {
    const file = option(args, '--findings');
    if (!file) throw new Error('import needs --findings <file>');
    const result = candidatesFromFindings(JSON.parse(fs.readFileSync(file, 'utf8')), { trailNumber: option(args, '--trail') });
    io.out.write(`${JSON.stringify(result, null, 2)}\n`);
    return result;
  }
  if (command === 'export') {
    const filter = { sessionId: option(args, '--session'), since: option(args, '--since'), until: option(args, '--until') };
    const rows = loadAuditRows(option(args, '--file'));
    const findings = buildFindingsRequest(rows, { ...filter, includeCommand: !args.includes('--no-command') });
    const headSha = option(args, '--head-sha');
    const check = buildCheckRequest(rows, { ...filter, branch: option(args, '--branch'), headSha });
    const result = { dryRun: !args.includes('--send'), findings, check };
    if (!result.dryRun) result.sent = await send({ env: io.env, findings, check, headSha });
    io.out.write(`${JSON.stringify(result, null, 2)}\n`);
    return result;
  }
  throw new Error('usage: thumbgate-entire-bridge.js export|import (see the header of this file)');
}

module.exports = { selectRows, findingFor, buildFindingsRequest, buildCheckRequest, candidatesFromFindings, send, main };

if (require.main === module) {
  main().catch((err) => { console.error(err.message); process.exitCode = 1; });
}
