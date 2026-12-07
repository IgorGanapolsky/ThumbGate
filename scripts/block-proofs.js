#!/usr/bin/env node
'use strict';

// Proof-carrying blocks: every recorded block must be re-derivable from its rule by a small, separate checker.
//
// Idea taken from Amazon Science, "Mathematical proof powered by AI, and no hallucinations" (Becker & Paulson,
// 18 Nov 2026, https://www.amazon.science/blog/mathematical-proof-powered-by-ai-and-no-hallucinations): an AI agent
// writes Isabelle proofs, and a proof assistant checks every step, so a step that does not check is caught at
// once instead of being trusted. Isabelle follows the LCF design: a large, clever, untrusted part searches for a
// proof, and a small kernel that does not share its code is the only thing that can accept one.
//
// ThumbGate's gate engine is the large part (thousands of lines of canonicalisation, unwrapping and special
// cases). This file adds the small part. For each deny or warn in audit-trail.jsonl:
//   1. the engine's own surfaces (scripts/gates-engine.js buildMatchSurfaces + canonicalizeCommandForGates) are
//      searched for a witness: the text the gate's pattern matched and where (untrusted search);
//   2. the witness is written down as a certificate: gate id, sha256 of the pattern, the text, the span;
//   3. `checkCertificate` (the kernel, about 40 lines, no imports beyond crypto) recompiles the pattern itself and
//      re-checks the match at that exact span. Only a certificate the kernel accepts counts as proven.
//
// Levels:
//   proven-literal  the pattern matches the command exactly as it was recorded. Nothing else has to be trusted.
//   proven-derived  the pattern matches text the engine derived from the command (a variable expanded, an
//                   `sh -c` string unwrapped, a canonical form). The kernel checks the match; the derivation step
//                   is named and trusted, and is the part a person should read.
//   unprovable      the rule still exists but no longer matches what was recorded: the rule changed since, or the
//                   log cut a long command at 200 characters. Such a block cannot be re-derived today.
//   no-catalog-rule the block names no rule in the current catalog: a built-in code check (secret scan, hard floor,
//                   PR-thread check), a rule removed since, or another project's learned gate. Counted apart.
//   no-pattern      a stateful catalog check (task scope, budgets, approvals) with no pattern. Counted apart:
//                   a proof here would need the state at the time, which the log does not keep.
//
// A proven block can still be suspect. When the witness runs across a command separator (`;`, `&&`, `||`, `|`,
// a newline) outside quotes, the rule matched by stitching two commands together, e.g. `pkill -f api; bash
// ~/.thumbgate/start.sh` matching a "do not kill ThumbGate" rule. Those are listed as likely false blocks.
//
// What a proof does NOT cover (the article's own caveat: the checker proves the formula, not that the formula
// is what you meant): a certificate shows that the rule's pattern matched. It does not show that the rule says
// what the person intended, nor the extra context some gates read (the current branch, a task scope). Report
// only: nothing here changes a gate or a decision.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const AUDIT_TRUNCATION_LENGTH = 200; // audit-trail.js sanitizeToolInput keeps 200 chars and appends '...'
const DEFAULT_DAYS = 30;

// ---------------------------------------------------------------------------------------------------------------
// Kernel. Deliberately independent of gates-engine.js: if the engine is wrong about a match, this disagrees.
// ---------------------------------------------------------------------------------------------------------------

function patternDigest(pattern) {
  return crypto.createHash('sha256').update(String(pattern)).digest('hex');
}

/** Compile a gate pattern the way gates are written: a leading PCRE-style `(?i)` / `(?ims)` becomes flags. */
function kernelCompile(pattern, extraFlags = '') {
  let source = String(pattern);
  let flags = '';
  const inline = /^\(\?([ims]+)\)/.exec(source);
  if (inline) {
    flags = Array.from(new Set(inline[1].split(''))).join('');
    source = source.slice(inline[0].length);
  }
  return new RegExp(source, flags + extraFlags);
}

/**
 * Accept or reject a certificate against the rule as it stands now.
 * @returns {{ ok: boolean, level?: 'proven-literal'|'proven-derived', reason?: string }}
 */
function checkCertificate(cert, gate) {
  if (!cert || typeof cert !== 'object') return { ok: false, reason: 'no certificate' };
  if (!gate || gate.id !== cert.gateId) return { ok: false, reason: 'no-catalog-rule' };
  if (typeof gate.pattern !== 'string' || !gate.pattern) return { ok: false, reason: 'no-pattern' };
  if (patternDigest(gate.pattern) !== cert.patternSha256) return { ok: false, reason: 'rule changed since the certificate' };
  const surface = String(cert.surface == null ? '' : cert.surface);
  const [start, end] = Array.isArray(cert.span) ? cert.span : [];
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end > surface.length) {
    return { ok: false, reason: 'span out of range' };
  }
  if (surface.slice(start, end) !== cert.witness) return { ok: false, reason: 'witness is not the text at the span' };
  let sticky;
  try {
    sticky = kernelCompile(gate.pattern, 'y');
  } catch (err) {
    return { ok: false, reason: `pattern does not compile: ${err.message}` };
  }
  sticky.lastIndex = start;
  const m = sticky.exec(surface);
  if (!m || m.index !== start || start + m[0].length !== end) return { ok: false, reason: 'pattern does not match at the span' };
  const literal = surface === String(cert.input == null ? '' : cert.input).trim();
  if (cert.derivation === 'literal' && !literal) return { ok: false, reason: 'certificate claims literal but text differs from the recorded input' };
  return { ok: true, level: literal ? 'proven-literal' : 'proven-derived' };
}

// ---------------------------------------------------------------------------------------------------------------
// Untrusted witness search: reuse the engine's own idea of what a gate looks at.
// ---------------------------------------------------------------------------------------------------------------

// Mirrors gates-engine.js REQUEST_BODY_GATE_IDS (not exported): gates that judge an outgoing HTTP request body.
const REQUEST_BODY_GATE_IDS = new Set(['outbound-chat-send', 'outbound-message-as-user']);

function engine() {
  return require('./gates-engine');
}

/** The recorded input a gate reads first: the shell command, else the file path. */
function recordedInput(toolInput = {}) {
  for (const field of ['command', 'file_path', 'path']) {
    const v = toolInput && toolInput[field];
    if (typeof v === 'string' && v.trim()) return { field, value: v };
  }
  return { field: null, value: '' };
}

function candidateTexts(toolName, toolInput, gate = {}) {
  const { buildMatchSurfaces, canonicalizeCommandForGates } = engine();
  const out = [];
  const push = (text, how) => {
    const v = String(text || '').trim();
    if (v && !out.some((c) => c.text === v)) out.push({ text: v, how });
  };
  const input = recordedInput(toolInput).value.trim();
  push(input, 'literal');
  let surfaces = [];
  // Same surfaces the engine builds for this gate: outbound-message gates also read the HTTP method, target and body.
  const includeRequestBody = REQUEST_BODY_GATE_IDS.has(gate && gate.id);
  try { surfaces = buildMatchSurfaces(toolName, toolInput || {}, { includeRequestBody }); } catch { surfaces = []; }
  for (const s of surfaces) {
    push(s, 'expanded or unwrapped');
    let canonical = '';
    try { canonical = canonicalizeCommandForGates(s); } catch { canonical = ''; }
    if (canonical && canonical !== s) push(canonical, 'canonical form');
    // Like the engine's gateMatchCandidates: each `; ` segment is searched even when the text was already canonical.
    for (const seg of (canonical || s).split('; ')) push(seg, 'canonical segment');
  }
  return out;
}

/**
 * True when [start, end) of a shell text holds a command separator outside quotes and outside a command
 * substitution. `kill $(pgrep x | grep thumbgate)` is one kill: the pipe only computes its argument.
 */
function spanCrossesCommands(text, start, end) {
  let quote = null;
  let depth = 0; // nesting of $( ... ) and backticks
  let backtick = false;
  for (let i = 0; i < end; i += 1) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '\\') { i += 1; continue; }
    if (ch === '$' && text[i + 1] === '(') { depth += 1; i += 1; continue; }
    if (ch === '`') { backtick = !backtick; continue; }
    if (depth > 0 && ch === ')' && !quote) { depth -= 1; continue; }
    if (quote === '"') {
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (i < start || depth > 0 || backtick) continue;
    if (ch === ';' || ch === '|' || ch === '\n') return true;
    // `&&` and a background `&` end a command; `2>&1` and `&>file` are redirections, not separators.
    if (ch === '&' && text[i - 1] !== '>' && text[i + 1] !== '>') return true;
  }
  return false;
}

/** Search for a witness and write it down as a certificate. Returns null when the pattern matches nothing. */
function certifyBlock(gate, toolName, toolInput = {}) {
  if (!gate || typeof gate.pattern !== 'string' || !gate.pattern) return null;
  let re;
  try { re = kernelCompile(gate.pattern); } catch { return null; }
  const { field, value } = recordedInput(toolInput);
  for (const { text, how } of candidateTexts(toolName, toolInput, gate)) {
    const m = re.exec(text);
    if (!m) continue;
    const span = [m.index, m.index + m[0].length];
    return {
      gateId: gate.id,
      patternSha256: patternDigest(gate.pattern),
      field,
      input: value,
      surface: text,
      derivation: text === value.trim() ? 'literal' : how,
      span,
      witness: m[0],
      crossesCommands: field === 'command' && spanCrossesCommands(text, span[0], span[1]),
    };
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------------
// Audit over the decision log.
// ---------------------------------------------------------------------------------------------------------------

function isTruncated(toolInput) {
  const c = toolInput && toolInput.command;
  return typeof c === 'string' && c.length === AUDIT_TRUNCATION_LENGTH + 3 && c.endsWith('...');
}

function loadCatalog(options = {}) {
  const gates = options.gates || engine().loadGatesConfig(options.configPath).gates || [];
  const byId = new Map();
  for (const g of gates) if (g && g.id && !byId.has(g.id)) byId.set(g.id, g);
  return byId;
}

function currentCatalogHash(configPath) {
  try {
    const file = configPath || process.env.THUMBGATE_GATES_CONFIG || path.join(__dirname, '..', 'config', 'gates', 'default.json');
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 12);
  } catch {
    return null;
  }
}

function readDecisions(options = {}) {
  const { readAuditLog, getAuditLogPath } = require('./audit-trail');
  const logPath = options.logPath || getAuditLogPath(options.feedbackDir ? { feedbackDir: options.feedbackDir } : {});
  return { logPath, rows: readAuditLog(logPath) };
}

/**
 * Re-derive every recorded block (and, with includeWarn, every warning) from its rule.
 * @returns report with counts, a proof rate over pattern gates, and one row per decision.
 */
function proveBlocks(options = {}) {
  const days = Number.isFinite(options.days) && options.days > 0 ? options.days : DEFAULT_DAYS;
  const since = (options.now || Date.now()) - days * 86400000;
  const decisions = new Set(options.includeWarn ? ['deny', 'warn'] : ['deny']);
  const { logPath, rows } = options.rows ? { logPath: null, rows: options.rows } : readDecisions(options);
  const catalog = loadCatalog(options);
  const catalogHash = currentCatalogHash(options.configPath);
  const counts = { 'proven-literal': 0, 'proven-derived': 0, unprovable: 0, 'no-catalog-rule': 0, 'no-pattern': 0 };
  const results = [];
  for (const row of rows) {
    if (!row || !decisions.has(row.decision) || !row.gateId) continue;
    const t = Date.parse(row.timestamp);
    if (Number.isFinite(t) && t < since) continue;
    const gate = catalog.get(row.gateId);
    const toolInput = row.toolInput && typeof row.toolInput === 'object' ? row.toolInput : {};
    let status;
    let cert = null;
    let reason = null;
    if (!gate) status = 'no-catalog-rule';
    else if (typeof gate.pattern !== 'string' || !gate.pattern) status = 'no-pattern';
    else {
      cert = certifyBlock(gate, row.toolName, toolInput);
      const verdict = checkCertificate(cert, gate);
      if (verdict.ok) status = verdict.level;
      else {
        status = 'unprovable';
        reason = isTruncated(toolInput) ? 'command was cut to 200 characters in the log' : (cert ? verdict.reason : 'pattern matches nothing that was recorded');
      }
    }
    counts[status] += 1;
    results.push({
      id: row.id || null,
      timestamp: row.timestamp || null,
      decision: row.decision,
      gateId: row.gateId,
      toolName: row.toolName || null,
      status,
      reason,
      catalogChanged: Boolean(row.catalogHash && catalogHash && row.catalogHash !== catalogHash),
      certificate: cert && status.startsWith('proven') ? cert : null,
      suspect: Boolean(cert && status.startsWith('proven') && cert.crossesCommands),
    });
  }
  const patternTotal = counts['proven-literal'] + counts['proven-derived'] + counts.unprovable;
  const proven = counts['proven-literal'] + counts['proven-derived'];
  return {
    logPath,
    days,
    decisions: Array.from(decisions),
    total: results.length,
    counts,
    proofRate: patternTotal ? Number((proven / patternTotal).toFixed(4)) : null,
    suspect: results.filter((r) => r.suspect).length,
    results,
  };
}

function pct(x) {
  return x == null ? 'n/a' : `${(x * 100).toFixed(1)}%`;
}

function formatReport(report, { limit = 10 } = {}) {
  const c = report.counts;
  const lines = [];
  lines.push(`Proof check of ${report.total} recorded ${report.decisions.join('/')} decision(s), last ${report.days} days`);
  if (report.logPath) lines.push(`Log: ${report.logPath}`);
  lines.push('');
  lines.push(`  proven on the exact input     ${c['proven-literal']}`);
  lines.push(`  proven on derived text        ${c['proven-derived']}  (match checked; the derivation step is trusted)`);
  lines.push(`  unprovable today              ${c.unprovable}`);
  lines.push(`  no catalog rule to re-check   ${c['no-catalog-rule']}  (built-in code check, or rule removed; not counted)`);
  lines.push(`  stateful check, no pattern    ${c['no-pattern']}  (not counted)`);
  lines.push('');
  lines.push(`Proof rate over pattern blocks: ${pct(report.proofRate)}`);
  const section = (title, rows, fmt) => {
    if (!rows.length) return;
    lines.push('');
    lines.push(title);
    for (const r of rows.slice(0, limit)) lines.push(`  ${fmt(r)}`);
    if (rows.length > limit) lines.push(`  ... ${rows.length - limit} more (use --json)`);
  };
  const clip = (t, n = 140) => (t.length > n ? `${t.slice(0, n)}...` : t);
  section('Likely false blocks (the match stitches separate commands together):',
    report.results.filter((r) => r.suspect),
    (r) => `${r.timestamp || '?'}  ${r.gateId}  matched "${clip(r.certificate.witness, 100)}"`);
  section('Blocks the checker could not re-derive:',
    report.results.filter((r) => r.status === 'unprovable'),
    (r) => `${r.timestamp || '?'}  ${r.gateId}${r.reason ? `: ${r.reason}` : ''}${r.catalogChanged ? ' (rules changed since)' : ''}`);
  section('Proven on derived text (read the derivation):',
    report.results.filter((r) => r.status === 'proven-derived'),
    (r) => `${r.gateId}  via ${r.certificate.derivation}: "${clip(r.certificate.witness, 60)}" in "${clip(r.certificate.surface, 100)}"`);
  lines.push('');
  lines.push('A proof shows the rule\'s pattern matched. It does not show the rule says what you meant: read the rule.');
  return lines.join('\n');
}

function parseCliArgs(argv) {
  const args = { json: false, warn: false, strict: false, days: DEFAULT_DAYS, file: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') args.json = true;
    else if (a === '--warn' || a === '--include-warn') args.warn = true;
    else if (a === '--strict') args.strict = true;
    else if (a.startsWith('--days=')) args.days = Number(a.slice(7));
    else if (a === '--days') args.days = Number(argv[++i]);
    else if (a.startsWith('--file=')) args.file = a.slice(7);
    else if (a === '--file') args.file = argv[++i];
    else if (a === '-h' || a === '--help') args.help = true;
  }
  return args;
}

const USAGE = 'Usage: npx thumbgate prove-blocks [--days 30] [--warn] [--json] [--strict] [--file <audit-trail.jsonl>]\n\n'
  + 'Re-checks every recorded block with a small checker that does not share the gate engine\'s code: each block\n'
  + 'must be re-derivable from its rule (the pattern, recompiled, matches the recorded command at a stated span).\n'
  + 'Report only. --strict exits 1 when any pattern block cannot be re-derived.';

function main(argv = process.argv.slice(2)) {
  const args = parseCliArgs(argv);
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  const report = proveBlocks({ days: args.days, includeWarn: args.warn, logPath: args.file || undefined });
  console.log(args.json ? JSON.stringify(report, null, 2) : formatReport(report));
  return args.strict && report.counts.unprovable > 0 ? 1 : 0;
}

// ---------------------------------------------------------------------------------------------------------------
// "Why was this blocked?" as a checkable trace, and receipts anyone can re-verify without trusting the log.
//
// Same article, second idea: Isabelle output stays readable so a person can audit each step, and an unchecked
// step goes back for revision instead of being trusted. A block explanation should read the same way: the rule,
// the exact text it matched and where, whether the small checker agrees, and what to do when it does not.
// ---------------------------------------------------------------------------------------------------------------

/**
 * Explain one recorded block as a proof-style trace. Picks the newest deny, or the one matching `id` / `gateId`.
 * @returns {null | { status, row, gate, certificate, verdict, nextStep }}
 */
function whyBlocked(options = {}) {
  const { rows } = options.rows ? { rows: options.rows } : readDecisions(options);
  const wanted = (r) => r && r.decision === 'deny' && r.gateId
    && (!options.id || r.id === options.id) && (!options.gateId || r.gateId === options.gateId);
  const row = rows.filter(wanted).sort((a, b) => String(b.timestamp || '').localeCompare(String(a.timestamp || '')))[0];
  if (!row) return null;
  const gate = loadCatalog(options).get(row.gateId) || null;
  const toolInput = row.toolInput && typeof row.toolInput === 'object' ? row.toolInput : {};
  let status;
  let certificate = null;
  let verdict = null;
  if (!gate) status = 'no-catalog-rule';
  else if (typeof gate.pattern !== 'string' || !gate.pattern) status = 'no-pattern';
  else {
    certificate = certifyBlock(gate, row.toolName, toolInput);
    verdict = checkCertificate(certificate, gate);
    status = verdict.ok ? verdict.level : 'unprovable';
  }
  const proven = status.startsWith('proven');
  let nextStep;
  if (proven && certificate.crossesCommands) {
    nextStep = `Likely a false block: the match stitches two separate commands together. Run \`thumbgate unblock ${row.gateId} --reason "..." --ttl 1h\`, then fix the pattern.`;
  } else if (proven) {
    nextStep = `The rule really matched. If the rule is wrong for this case: \`thumbgate unblock ${row.gateId} --reason "..." --ttl 1h\` (refused for catastrophic, secret and self-protect gates).`;
  } else {
    nextStep = 'The checker cannot re-derive this block. Treat it as unverified, do not retry the same call, and ask a human instead of forcing it through.';
  }
  return { status, row, gate, certificate: proven ? certificate : null, verdict, nextStep };
}

function formatWhy(result) {
  if (!result) return 'No recorded block found. Nothing to explain.';
  const { row, gate, certificate: c, status } = result;
  const clip = (t, n = 160) => (String(t).length > n ? `${String(t).slice(0, n)}...` : String(t));
  const lines = [`Why was this blocked? ${row.timestamp || '?'}  gate ${row.gateId}  (${row.toolName || 'tool'})`, ''];
  lines.push(`  1. Rule      ${gate ? clip(gate.message || gate.description || gate.id) : 'not in the current catalog (built-in code check or removed rule)'}`);
  if (c) {
    lines.push(`  2. Matched   "${clip(c.witness, 100)}" at characters ${c.span[0]}-${c.span[1]} of ${c.derivation === 'literal' ? 'the command as recorded' : `text derived from it (${c.derivation})`}`);
    lines.push(`  3. Checked   proven by a checker that shares no code with the gate engine (${status}); rule fingerprint ${c.patternSha256.slice(0, 12)}`);
    if (c.crossesCommands) lines.push('  4. Warning   the match runs across a command separator');
  } else {
    lines.push(`  2. Matched   not re-derivable (${status})`);
  }
  lines.push('', `  Next: ${result.nextStep}`, '', '  A proof shows the rule matched, not that the rule says what you meant. Read the rule.');
  return lines.join('\n');
}

/** Re-verify a saved receipt (the `certificate` from `why-blocked --json`) against the rules as they stand now. */
function verifyReceipt(receipt, options = {}) {
  const cert = receipt && receipt.certificate ? receipt.certificate : receipt;
  const gate = cert && cert.gateId ? loadCatalog(options).get(cert.gateId) || null : null;
  return checkCertificate(cert, gate);
}

const WHY_USAGE = 'Usage: npx thumbgate why-blocked [--gate <id>] [--id <audit id>] [--file <audit-trail.jsonl>] [--json]\n'
  + '       npx thumbgate why-blocked --verify <receipt.json>\n\n'
  + 'Explains the newest recorded block as a short trace (rule, matched text and span, checker verdict, next step).\n'
  + '--json prints a receipt; --verify re-checks a saved receipt against today\'s rules without trusting the log.';

function whyMain(argv = process.argv.slice(2)) {
  const opt = {};
  let json = false;
  let verify = null;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') json = true;
    else if (a === '--gate') opt.gateId = argv[++i];
    else if (a.startsWith('--gate=')) opt.gateId = a.slice(7);
    else if (a === '--id') opt.id = argv[++i];
    else if (a.startsWith('--id=')) opt.id = a.slice(5);
    else if (a === '--file') opt.logPath = argv[++i];
    else if (a.startsWith('--file=')) opt.logPath = a.slice(7);
    else if (a === '--verify') verify = argv[++i];
    else if (a.startsWith('--verify=')) verify = a.slice(9);
    else if (a === '-h' || a === '--help') {
      console.log(WHY_USAGE);
      return 0;
    }
  }
  if (verify) {
    let receipt;
    try { receipt = JSON.parse(fs.readFileSync(verify, 'utf8')); } catch (err) {
      console.error(`Cannot read receipt: ${err.message}`);
      return 2;
    }
    const verdict = verifyReceipt(receipt);
    console.log(json ? JSON.stringify(verdict, null, 2) : (verdict.ok ? `Receipt verified (${verdict.level}).` : `Receipt rejected: ${verdict.reason}`));
    return verdict.ok ? 0 : 1;
  }
  const result = whyBlocked(opt);
  if (json) {
    console.log(JSON.stringify(result ? {
      status: result.status, gateId: result.row.gateId, timestamp: result.row.timestamp || null,
      certificate: result.certificate, nextStep: result.nextStep,
    } : null, null, 2));
  } else console.log(formatWhy(result));
  return 0;
}

module.exports = {
  WHY_USAGE,
  whyBlocked,
  formatWhy,
  verifyReceipt,
  whyMain,
  USAGE,
  patternDigest,
  kernelCompile,
  checkCertificate,
  certifyBlock,
  spanCrossesCommands,
  proveBlocks,
  formatReport,
  parseCliArgs,
  main,
};

if (require.main === module) {
  process.exitCode = main();
}
