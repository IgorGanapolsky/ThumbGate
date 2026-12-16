'use strict';

/**
 * rule-preview.js: try a rule on your own history before it blocks anything.
 *
 *   thumbgate rule-preview --pattern "npm publish" [--tool Bash] [--field command] [--days 30] [--json]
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

function previewRule({ pattern, tool, field, days = 30, entries, now = Date.now() } = {}) {
  const { re, error } = compilePattern(pattern);
  if (error) return { ok: false, error };
  const rows = Array.isArray(entries) ? entries : readAuditLog();
  const since = Number.isFinite(Number(days)) && Number(days) > 0 ? now - Number(days) * DAY_MS : 0;
  const result = { ok: true, pattern, tool: tool || null, days: Number(days) || null, scanned: 0, matched: 0, alreadyAllowed: 0, alreadyRefused: 0, incomplete: 0, examples: [] };
  for (const entry of rows) {
    if (!entry || entry.decision === 'override' || entry.decision === 'rule-change') continue;
    if (tool && String(entry.toolName).toLowerCase() !== String(tool).toLowerCase()) continue;
    const at = Date.parse(entry.timestamp);
    if (since && Number.isFinite(at) && at < since) continue;
    const text = textOf(entry, field);
    // The audit trail cuts strings at 200 characters and hides edit content, so a miss on those rows proves nothing.
    if (isIncomplete(entry, field, text)) result.incomplete += 1;
    if (!text) continue;
    result.scanned += 1;
    if (!re.test(text)) continue;
    result.matched += 1;
    // A warning lets the call run, so it counts as let through; only a deny was actually refused.
    const letThrough = entry.decision !== 'deny';
    if (letThrough) result.alreadyAllowed += 1; else result.alreadyRefused += 1;
    if (result.examples.length < MAX_EXAMPLES && letThrough) result.examples.push({ at: entry.timestamp, tool: entry.toolName, text: text.slice(0, 160) });
  }
  result.verdict = result.scanned === 0
    ? 'No recorded calls to test against yet. Work normally for a while, then run this again.'
    : result.alreadyAllowed === 0
      ? (result.incomplete
        ? `Nothing in the recorded text matched, but ${result.incomplete} call(s) were cut short or hidden in the audit trail, so this is not proof it is safe.`
        : 'Safe to turn on: nothing you already did would have been hit.')
      : `Would have hit ${result.alreadyAllowed} call(s) you let through. Read the examples; narrow the pattern if any were fine.`;
  // Three states, as in AWS Greenlight's policy checks: "inconclusive" is not a pass.
  result.status = result.scanned === 0 || (result.alreadyAllowed === 0 && result.incomplete > 0)
    ? 'inconclusive'
    : result.alreadyAllowed === 0 ? 'verified' : 'not_verified';
  return result;
}

function format(r) {
  const lines = [`Rule preview for /${r.pattern}/${r.tool ? ` on ${r.tool}` : ''}${r.days ? `, last ${r.days} days` : ''}`,
    `  Calls checked      : ${r.scanned}`, `  Would match        : ${r.matched}`,
    `  ...you had allowed : ${r.alreadyAllowed}`, `  ...already refused : ${r.alreadyRefused}`, `  Cut short or hidden: ${r.incomplete}`];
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
  const r = previewRule({ pattern: args.pattern === true ? '' : args.pattern, tool: args.tool, field: args.field, days: args.days === undefined ? 30 : args.days, entries });
  if (!r.ok) { error(r.error); return 1; }
  log(args.json ? JSON.stringify(r, null, 2) : format(r));
  // --check is for CI: only "verified" passes, so an inconclusive preview fails the step.
  return args.check && r.status !== 'verified' ? 2 : 0;
}

module.exports = { previewRule, compilePattern, format, runCli };
