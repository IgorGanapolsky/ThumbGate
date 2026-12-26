#!/usr/bin/env node
'use strict';

/**
 * coordination-health-check.js: fail loudly when the shared-memory log shows an agent acted on a
 * person without a PREFLIGHT line first, or when funnel numbers cannot separate real users from tests.
 *
 *   node scripts/coordination-health-check.js section5.txt [--now=ISO] [--hours=24] [--funnel=counts.json]
 *
 * section5.txt is the section 5 text of the Shared Memory doc (lines starting with "[2026-").
 * counts.json: {"cli_init_total":n,"cli_init_ci":n,"cli_init_is_test":n} from PostHog 818234 over the same days.
 * Exit 1 on any finding. It reads the log as written, so it cannot prove an agent never skipped the
 * doc, only that no line shows the check.
 */

const fs = require('node:fs');

const LINE = /^\[(\d{4})-(\d{2})-(\d{2})\s+(?:(\d{1,2}):(\d{2})\s*(AM|PM)?\s*)?ET\]\s*\[([^\]]+)\]\s*(ACTION|PREFLIGHT)\s*:\s*(.*)$/i;
const NO_PERSON = /^(|none|n\/a|na|-|—|none contacted|no one)$/i;
// Internal targets are not outreach; only contact-like actions on an outside name need a preflight.
const INTERNAL = /^(igor|all agents|fleet|fleet loop|claude|coordinator|codex|hermes|instinct|linear|gemini|antigravity|chatgpt|dot|duet|grok|caddy|ship engineer|security alert|pr shepherd|no outreach|\$0 spend|.*messaging|.*sprint|.*audit|.*triage)$/i;
const OUTREACH = /\b(repl(y|ied)|sent|send|email|dm\b|comment|post(ed)?|messag|accept|invit|intro|follow[- ]?up|contact)/i;
const ET = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' });

// Milliseconds Eastern is behind UTC at the given instant (4h in summer, 5h in winter).
function etBehindUtcMs(instant) {
  const p = Object.fromEntries(ET.formatToParts(new Date(instant)).map((x) => [x.type, Number(x.value)]));
  return instant - Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
}

function parseWhen(y, mo, d, h, mi, ap) {
  let hour = h === undefined ? 12 : Number(h);
  if (ap) hour = (hour % 12) + (/pm/i.test(ap) ? 12 : 0);
  const local = Date.UTC(Number(y), Number(mo) - 1, Number(d), hour, Number(mi || 0));
  return local + etBehindUtcMs(local + etBehindUtcMs(local));
}

function parseLog(text) {
  const out = [];
  // Some agents join several entries on one doc line with a literal "\n"; split them like shared-memory-graph.js does.
  const lines = String(text || '').split(/\r?\n/).flatMap((l) => l.split(/\\n(?=\\?\[\d{4}-\d{2}-\d{2})/));
  for (const raw of lines) {
    const m = LINE.exec(raw.trim().replace(/\\([[\]#_()<>*])/g, '$1'));
    if (!m) continue;
    const [, y, mo, d, h, mi, ap, agentRaw, kind, rest] = m;
    const who = (/\|\s*WHO:\s*([^|]*)/i.exec(rest) || [])[1] || '';
    out.push({
      idx: out.length,
      at: parseWhen(y, mo, d, h, mi, ap),
      agent: agentRaw.replace(/,.*$/, '').trim().toLowerCase(),
      kind: /^PREFLIGHT\b/i.test(rest) && /shared-memory-graph preflight/i.test(rest) ? 'PREFLIGHT' : kind.toUpperCase(),
      text: rest,
      who: who.trim(),
    });
  }
  return out;
}

function personKeys(who) {
  return who.replace(/\(.*?\)/g, ' ').replace(/\bn\/a\b/gi, ' ').split(/[,;/&]|\band\b/i).map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 1 && !NO_PERSON.test(s) && !INTERNAL.test(s) && !/^(none\b|no (held|one|outreach)\b|\$\d)/.test(s));
}

// The name a PREFLIGHT line checked: the text between "PREFLIGHT:" and the first "|", never the keyword itself.
function preflightName(text) {
  return String(text).replace(/^\s*(ACTION:\s*)?PREFLIGHT\s*:?\s*/i, '').split('|')[0].toLowerCase();
}

function checkPreflights(entries, { now, hours = 24, lookbackHours = 48 }) {
  const findings = [];
  const since = now - hours * 3600e3;
  for (const e of entries) {
    if (e.kind !== 'ACTION' || e.at < since || e.at > now + 3600e3 || !OUTREACH.test(e.text.split('|')[0])) continue;
    for (const key of personKeys(e.who)) {
      const seen = entries.some((p) => p.kind === 'PREFLIGHT' && p.agent === e.agent && (p.at < e.at || (p.at === e.at && p.idx < e.idx))
        && p.at >= e.at - lookbackHours * 3600e3 && preflightName(p.text).includes(key));
      if (!seen) findings.push(`NO PREFLIGHT: [${e.agent}] acted on "${key}" at ${new Date(e.at).toISOString()} with no PREFLIGHT line for that name in the prior ${lookbackHours}h`);
    }
  }
  return findings;
}

function checkFunnel(c) {
  if (!c) return [];
  const total = Number(c.cli_init_total) || 0;
  const split = (Number(c.cli_init_ci) || 0) + (Number(c.cli_init_is_test) || 0);
  if (total >= 50 && split === 0) {
    return [`FUNNEL CANNOT SEPARATE TESTS: ${total} cli_init events and none marked ci or is_test, so every count is unverified`];
  }
  return [];
}

function run(text, opts = {}) {
  const now = opts.now ?? Date.now();
  const entries = parseLog(text);
  const findings = [...checkPreflights(entries, { now, hours: opts.hours }), ...checkFunnel(opts.funnel)];
  return { entries: entries.length, preflights: entries.filter((e) => e.kind === 'PREFLIGHT').length, findings };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const opt = (n) => (args.find((a) => a.startsWith(`--${n}=`)) || '').slice(n.length + 3);
  const file = args.find((a) => !a.startsWith('--'));
  if (!file) { console.error('usage: coordination-health-check.js section5.txt [--now=ISO] [--hours=24] [--funnel=counts.json]'); process.exit(2); }
  const funnel = opt('funnel') ? JSON.parse(fs.readFileSync(opt('funnel'), 'utf8')) : null;
  const r = run(fs.readFileSync(file, 'utf8'), { now: opt('now') ? Date.parse(opt('now')) : Date.now(), hours: Number(opt('hours')) || 24, funnel });
  console.log(JSON.stringify({ entries: r.entries, preflights: r.preflights, findings: r.findings.length }));
  for (const f of r.findings) console.error(f);
  process.exit(r.findings.length ? 1 : 0);
}

module.exports = { parseLog, checkPreflights, checkFunnel, run };
