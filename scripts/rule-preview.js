'use strict';

/**
 * rule-preview.js: try a rule on your own history before it blocks anything.
 *
 *   thumbgate rule-preview --pattern "npm publish" [--tool Bash] [--field command] [--days 30] [--expect-match "<synthetic example>"] [--json]
 *
 * Replays the pattern over the audit trail (every tool call ThumbGate has seen) and reports how many calls
 * it would have hit, how many of those you had already allowed, and a few examples. The idea, borrowed from
 * Cerbos' policy migrations, is to run a change against real traffic first and only turn it on once the
 * result matches what you expect. Read-only: nothing is written and no rule is created.
 */

const { readAuditLog } = require('./audit-trail');

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_EXAMPLES = 5;

function compilePattern(pattern) {
  if (typeof pattern !== 'string' || !pattern.trim()) return { error: 'Give a pattern: --pattern "<regex>".' };
  if (pattern.length > 300) return { error: 'The pattern is over 300 characters. Shorten it.' };
  try { return { re: new RegExp(pattern, 'i') }; } catch (err) { return { error: `Cannot read the pattern as a regex: ${err.message}` }; }
}

function textOf(entry, field) {
  const input = entry && entry.toolInput && typeof entry.toolInput === 'object' ? entry.toolInput : {};
  const value = field ? input[field] : (input.command ?? input.file_path ?? input.path ?? input.url);
  return typeof value === 'string' ? value : '';
}

function isIncomplete(entry, field, text) {
  if (/\.\.\.$/.test(text) && text.length >= 200) return true;
  // Secrets are stored as embedded [REDACTED:<kind>] markers, so a pattern aimed at the secret cannot match.
  if (/\[REDACTED:[^\]]*\]/i.test(text)) return true;
  const input = entry && entry.toolInput && typeof entry.toolInput === 'object' ? entry.toolInput : {};
  if (field) return /^\[redacted:/.test(String(input[field] || ''));
  return Object.values(input).some((v) => typeof v === 'string' && /^\[redacted:\d+ chars\]$/.test(v));
}

function previewRule({ pattern, tool, field, days = 30, expectMatch, entries, now = Date.now() } = {}) {
  const { re, error } = compilePattern(pattern);
  if (error) return { ok: false, error };
  if (expectMatch !== undefined && (typeof expectMatch !== 'string' || !expectMatch.trim() || expectMatch.length > 200)) {
    return { ok: false, error: '--expect-match requires a nonempty synthetic example of at most 200 characters.' };
  }
  // The synthetic example checks intent, not execution, and never appears in the report.
  const expectMatchPassed = expectMatch === undefined ? null : re.test(expectMatch);
  const rows = Array.isArray(entries) ? entries : readAuditLog();
  const since = Number.isFinite(Number(days)) && Number(days) > 0 ? now - Number(days) * DAY_MS : 0;
  const result = { ok: true, pattern, tool: tool || null, days: Number(days) || null, scanned: 0, matched: 0, alreadyAllowed: 0, alreadyRefused: 0, heldOrUnknown: 0, incomplete: 0, expectMatchPassed, field: field || null, examples: [] };
  for (const entry of rows) {
    if (!entry || entry.decision === 'override') continue;
    if (tool && String(entry.toolName).toLowerCase() !== String(tool).toLowerCase()) continue;
    const at = Date.parse(entry.timestamp);
    if (!Number.isFinite(at)) { result.incomplete += 1; continue; }
    if (since && at < since) continue;
    const text = textOf(entry, field);
    // The audit trail cuts strings at 200 characters and hides edit content, so a miss on those rows proves nothing.
    if (isIncomplete(entry, field, text)) { result.incomplete += 1; continue; }
    if (!text) continue;
    result.scanned += 1;
    if (!re.test(text)) continue;
    result.matched += 1;
    // Only allow and warn indicate the gate did not stop the call; neither proves execution.
    const letThrough = entry.decision === 'allow' || entry.decision === 'warn';
    if (letThrough) result.alreadyAllowed += 1;
    else if (entry.decision === 'deny') result.alreadyRefused += 1;
    else result.heldOrUnknown += 1;
    if (result.examples.length < MAX_EXAMPLES && letThrough) result.examples.push({ at: entry.timestamp, tool: entry.toolName, text: text.slice(0, 160) });
  }
  if (result.alreadyAllowed > 0 || expectMatchPassed === false) {
    result.status = 'not_verified';
    result.verdict = [
      ...(expectMatchPassed === false ? ['The pattern missed your expected example.'] : []),
      ...(result.alreadyAllowed > 0 ? [`Would have matched ${result.alreadyAllowed} call(s) the gate previously let through. Inspect the examples before using it.`] : []),
    ].join(' ');
  } else if (result.scanned === 0 || result.incomplete > 0 || result.heldOrUnknown > 0 || expectMatchPassed === null) {
    result.status = 'inconclusive';
    result.verdict = [
      ...(result.scanned === 0 ? ['No recorded calls to test against yet.'] : []),
      ...(result.incomplete > 0 ? [`${result.incomplete} record(s) could not be evaluated, so this is not proof it is safe.`] : []),
      ...(result.heldOrUnknown > 0 ? [`${result.heldOrUnknown} matching held or unknown decision(s) need review.`] : []),
      ...(expectMatchPassed === null ? ['Supply a synthetic intended match with --expect-match.'] : []),
    ].join(' ');
  } else {
    result.status = 'verified';
    result.verdict = 'Matched your synthetic example and found no previously allowed matches in this sample. This is not proof of safety or runtime enforcement.';
  }
  return result;
}

function format(r) {
  const lines = [`Rule preview for /${r.pattern}/${r.tool ? ` on ${r.tool}` : ''}${r.days ? `, last ${r.days} days` : ''}`,
    `  Calls checked      : ${r.scanned}`, `  Would match        : ${r.matched}`,
    `  Field              : ${r.field || 'default tool input'}`,
    `  ...gate let through: ${r.alreadyAllowed}`, `  ...already refused : ${r.alreadyRefused}`,
    `  ...held or unknown : ${r.heldOrUnknown}`, `  Incomplete records : ${r.incomplete}`,
    `  Expected match     : ${r.expectMatchPassed === null ? 'not supplied' : r.expectMatchPassed ? 'yes' : 'no'}`];
  for (const ex of r.examples) lines.push(`    ${ex.at} ${ex.tool}: ${ex.text}`);
  lines.push(`  Status             : ${r.status}`, r.verdict);
  return lines.join('\n');
}

function runCli(argv = [], opts = {}) {
  const { log = console.log, error = console.error, entries } = opts;
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (!argv[i].startsWith('--')) continue;
    const [k, inline] = argv[i].slice(2).split(/=(.*)/s);
    if (inline !== undefined) args[k] = inline;
    else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) { args[k] = argv[i + 1]; i += 1; } else args[k] = true;
  }
  const r = previewRule({ pattern: args.pattern === true ? '' : args.pattern, tool: args.tool, field: args.field, expectMatch: args['expect-match'], days: args.days === undefined ? 30 : args.days, entries });
  if (!r.ok) { error(r.error); return 1; }
  log(args.json ? JSON.stringify(r, null, 2) : format(r));
  // --check is for CI: only "verified" passes, so an inconclusive preview fails the step.
  return args.check && r.status !== 'verified' ? 2 : 0;
}

module.exports = { previewRule, compilePattern, format, runCli };
