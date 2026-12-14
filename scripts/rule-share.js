#!/usr/bin/env node
'use strict';

/**
 * rule-share.js
 *
 * Share prevention rules through the team's own git repo, with no hosted service. Idea borrowed from ServiceNow's
 * Craft Sharing Protocol (The New Stack, 2026-12-09): a lesson one person teaches an agent is saved as a small file
 * that carries the fix, the reason, a fingerprint per version and the name of the person who signed it off, lives in a
 * repo the team already owns, and is scrubbed of secrets before it is shared. ThumbGate's rules are the same kind of
 * lesson, so they get the same treatment.
 *
 *   thumbgate share-rules export --signed-by "Name" [--why "reason"]   write thumbgate-rules/<id>.json for each local rule
 *   thumbgate share-rules import                                       enforce every valid file in thumbgate-rules/
 *   thumbgate share-rules check                                        report files that are new, changed, invalid or retired
 *
 * Nothing is shared without a named sign-off. A file whose fingerprint does not match its content, whose pattern is not
 * a valid regex, or whose text a secret scanner flags is rejected, never enforced. Deleting a file retires the rule on
 * the next import. The hosted Team sync (`thumbgate team`) is a separate path and is untouched.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DIR_NAME = 'thumbgate-rules';
const FORMAT = 'thumbgate-rule/1';
const MAX_WHY = 400;

function sha256(value) { return crypto.createHash('sha256').update(String(value)).digest('hex'); }

/** One fingerprint per version of a rule: it changes whenever the pattern, mode, message or reason changes. */
function fingerprintOf(rule) {
  return sha256(JSON.stringify([rule.pattern, rule.mode, rule.message || '', rule.why || '']));
}

function team() { return require('./team-rules'); }

function ruleFile(dir, id) { return path.join(dir, `${id}.json`); }

function readRuleFiles(dir) {
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort(); } catch { return []; }
  return names.map((name) => {
    try { return { name, data: JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) }; } catch { return { name, error: 'not_valid_json' }; }
  });
}

/** Returns { ok, rule } for a file that may be enforced, or { ok:false, error }. */
function verifyRuleFile(data) {
  if (!data || typeof data !== 'object' || data.format !== FORMAT) return { ok: false, error: 'unknown_format' };
  const signedBy = String(data.signedOffBy || '').trim();
  if (!signedBy) return { ok: false, error: 'no_sign_off' };
  const why = String(data.why || '').trim();
  if (why.length > MAX_WHY) return { ok: false, error: 'why_too_long' };
  const valid = team().validateRuleInput({ pattern: data.pattern, message: data.message, mode: data.mode });
  if (!valid.ok) return valid;
  if (why && team().validateRuleInput({ pattern: 'x', message: why, mode: 'warn' }).ok !== true) return { ok: false, error: 'secret_detected_in_rule' };
  const rule = { ...valid.rule, why };
  if (data.fingerprint !== fingerprintOf(rule)) return { ok: false, error: 'fingerprint_mismatch' };
  return { ok: true, rule: { ...rule, signedOffBy: signedBy, signedAt: String(data.signedAt || ''), supersedes: data.supersedes || null, fingerprint: data.fingerprint } };
}

function gateFrom(rule) {
  const deny = rule.mode === 'deny';
  return {
    id: `repo-${rule.id}`, scope: 'global', active: true, trigger: 'repo-rules', origin: 'repo', repoRuleId: rule.id, repoFingerprint: rule.fingerprint,
    pattern: rule.pattern, action: deny ? 'block' : 'warn', severity: deny ? 'critical' : 'medium',
    ...(deny ? { hardDeny: true } : {}),
    message: `Shared rule signed off by ${rule.signedOffBy}: ${rule.message || rule.pattern}${rule.why ? ` (why: ${rule.why})` : ''}`,
    occurrences: 1, promotedAt: rule.signedAt || new Date().toISOString(), expiresAt: null, lastFiredAt: null, source: 'repo',
  };
}

/** Write one file per local rule. Needs a named sign-off; an unchanged rule keeps its file, a changed one records what it replaced. */
function exportRules({ cwd = process.cwd(), feedbackDir, signedBy, why = '', now = new Date() } = {}) {
  const who = String(signedBy || '').trim();
  if (!who) throw new Error('A person must sign off a shared rule: pass --signed-by "Your Name".');
  const dir = path.join(cwd, DIR_NAME);
  const out = { written: [], unchanged: [], skipped: [] };
  // Gates imported from the repo already have their file; exporting their display message would rewrite it.
  for (const g of team().shareableLocalGates({ feedbackDir }).filter((x) => x.origin !== 'repo')) {
    const valid = team().validateRuleInput({ pattern: g.pattern, message: g.message, mode: g.action === 'block' ? 'deny' : 'warn' });
    if (!valid.ok) { out.skipped.push({ id: g.id, error: valid.error }); continue; }
    const reason = String(why || g.why || '').trim().slice(0, MAX_WHY);
    if (reason && team().validateRuleInput({ pattern: 'x', message: reason, mode: 'warn' }).ok !== true) { out.skipped.push({ id: g.id, error: 'secret_detected_in_rule' }); continue; }
    const rule = { ...valid.rule, why: reason };
    const fingerprint = fingerprintOf(rule);
    const file = ruleFile(dir, rule.id);
    let previous = null;
    try { previous = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* new rule */ }
    if (previous && previous.fingerprint === fingerprint) { out.unchanged.push(rule.id); continue; }
    const body = {
      format: FORMAT, id: rule.id, pattern: rule.pattern, mode: rule.mode, message: rule.message, why: rule.why,
      fingerprint, signedOffBy: who, signedAt: now.toISOString(), ...(previous && previous.fingerprint ? { supersedes: previous.fingerprint } : {}),
    };
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`);
    out.written.push(rule.id);
  }
  return out;
}

/** Enforce the valid files, drop gates whose file was removed. With check: true nothing is written. */
function importRules({ cwd = process.cwd(), feedbackDir, check = false } = {}) {
  const dir = path.join(cwd, DIR_NAME);
  const files = readRuleFiles(dir);
  const t = team();
  const data = t.loadLocalGates({ feedbackDir });
  const current = new Map(data.gates.filter((g) => g && g.origin === 'repo').map((g) => [g.repoRuleId, g]));
  const result = { added: [], updated: [], unchanged: [], retired: [], rejected: [] };
  const keep = [];
  const seen = new Set();
  for (const f of files) {
    const verdict = f.error ? { ok: false, error: f.error } : verifyRuleFile(f.data);
    if (!verdict.ok) {
      result.rejected.push({ file: f.name, error: verdict.error });
      // A bad edit must not switch off the last good version: keep that gate until the file is deleted.
      const stem = f.name.replace(/\.json$/, '');
      if (current.has(stem) && !seen.has(stem)) { seen.add(stem); keep.push(current.get(stem)); }
      continue;
    }
    const rule = verdict.rule;
    if (f.name !== `${rule.id}.json` || seen.has(rule.id)) { result.rejected.push({ file: f.name, error: 'file_name_does_not_match_id' }); continue; }
    seen.add(rule.id);
    const gate = gateFrom(rule);
    const had = current.get(rule.id);
    if (!had) result.added.push(rule.id);
    else if (had.repoFingerprint !== rule.fingerprint) result.updated.push(rule.id);
    else result.unchanged.push(rule.id);
    keep.push(gate);
  }
  for (const id of current.keys()) if (!seen.has(id)) result.retired.push(id);
  if (!check) {
    data.gates = [...keep, ...data.gates.filter((g) => !(g && g.origin === 'repo'))];
    const file = t.gatesPath({ feedbackDir });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
  }
  result.ok = !result.rejected.length && (!check || !(result.added.length || result.updated.length || result.retired.length));
  return result;
}

function shareRulesCommand(argv = [], { cwd = process.cwd(), feedbackDir, log = console.log } = {}) {
  const sub = argv[0] || 'check';
  const flag = (name) => { const i = argv.indexOf(`--${name}`); return i !== -1 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : undefined; };
  const json = argv.includes('--json');
  let result;
  try {
    if (sub === 'export') result = { ...exportRules({ cwd, feedbackDir, signedBy: flag('signed-by'), why: flag('why') }), ok: true };
    else if (sub === 'import') result = importRules({ cwd, feedbackDir });
    else if (sub === 'check') result = importRules({ cwd, feedbackDir, check: true });
    else { log('Usage: thumbgate share-rules <export --signed-by "Name" [--why "reason"] | import | check> [--json]'); return 1; }
  } catch (err) {
    log(err && err.message ? err.message : String(err));
    return 1;
  }
  if (json) log(JSON.stringify(result, null, 2));
  else {
    for (const [k, v] of Object.entries(result)) if (Array.isArray(v) && v.length) log(`${k}: ${v.map((x) => (typeof x === 'string' ? x : `${x.file || x.id} (${x.error})`)).join(', ')}`);
    if (sub === 'export') log(`Commit ${DIR_NAME}/ so teammates get these rules; they run \`thumbgate share-rules import\` after pulling.`);
  }
  return result.ok === false ? 1 : 0;
}

module.exports = { DIR_NAME, FORMAT, fingerprintOf, verifyRuleFile, gateFrom, exportRules, importRules, shareRulesCommand };
