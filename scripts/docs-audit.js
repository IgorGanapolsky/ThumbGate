#!/usr/bin/env node
'use strict';
/**
 * Docs audit: grades every Markdown file in docs/ from 1 to 100 and writes docs/DOCS-AUDIT.md.
 *
 * What is checked per file, all by script: relative links; CLI commands and their flags in code
 * (against bin/cli.js and scripts/cli-schema.js); backticked repo paths; THUMBGATE_* env vars
 * (against non-doc source); Pro and Team prices (against scripts/commercial-offer.js); banned
 * wording and the banned claims in config/product-facts.json; private or local URLs; with
 * --check-urls, every http(s) URL (a 404, 410 or 5xx counts as broken). A short list of manual
 * findings (MANUAL below) records false statements found by reading a doc; each applies only while
 * its text is still in the file. Config keys are not checked.
 *
 *   node scripts/docs-audit.js --json=out.json [--root=DIR] [--check-urls] [--url-cache=urls.json]
 *   node scripts/docs-audit.js --write --before=before.json   # write docs/DOCS-AUDIT.md
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const BT = String.fromCharCode(96);
const HISTORICAL = ['docs/designs/', 'docs/decisions/', 'docs/adr/', 'docs/research/', 'docs/specs/', 'docs/archive/', 'docs/papers/', 'docs/feature-requests/'];
const INTERNAL_DIRS = ['business', 'sales', 'commercial', 'launch', 'social', 'seo-gsd', 'pitch', 'positioning', 'channels', 'udemy', 'proof'];
const INTERNAL_FILES = ['COMMERCIAL_TRUTH.md', 'MOAT.md', 'MARKETING_COPY_CONGRUENCE.md', 'gpt-store-submission.md', 'chatgpt-gpt-instructions.md', 'mcp-hub-submission.md', 'IDE_MARKETPLACE_DISTRIBUTION.md', 'FEDERAL.md', 'ENTERPRISE_SECURITY_TEAMS.md', 'WORKFLOW_HARDENING_SPRINT.md', 'ARCHITECTURE-SCORECARD.md', 'RISK_MANAGEMENT_SCORECARD.md', 'A_PLUS_EVIDENCE_CONTRACT.md', 'EVALUATION_A_PLUS.md', 'PUBLISH-BLOCKER-2026-12-13.md', 'npm-strategy.md', 'funnel-2026-11-19.md', 'revenue-funnel-2026-11-18.md', 'geo-strategy-for-ai-agents.md', 'DATABRICKS.md', 'MCP_AUTONOMOUS_SETUP.md', 'session-review-phase1.md', 'THUMBGATE-CASE-STUDIES.md', 'PAPERBANANA.md', 'ops/RAILWAY_BILLING_SETUP.md', 'ops/aplus-loop-handover.md', 'ops/aplus-loop-launch-hold.md', 'ops/aplus-loop-state-correction.md', 'ops/claude-code-value.md', 'ops/posthog-funnel-delivery.md', 'ops/decision-log.md', 'ops/agent-coordination.md', 'ops/team-features-audit.md', 'legal/MSA_SOW_TEMPLATE.md', 'legal/PRODUCT_COUNSEL_CHECKLIST.md', 'legal/EMPLOYMENT_IP_HYGIENE.md', 'legal/COMMERCIAL_LEGAL_FIRST_PASS.md', 'legal/TERMS_OF_SERVICE_DRAFT.md', 'case-studies/pureide.md', 'enterprise/gcp-dfcx-pilot.md', 'agents/agent-coordination.md'];
const RECEIPT_DIRS = ['receipts', 'evidence', 'audit', 'drift', 'benchmarks', 'demo', 'reviews', 'compat', 'guard'];
const CONTRIB = ['SEMVER_POLICY.md', 'CHANGESET_STRATEGY.md', 'RELEASE-ROLLBACK.md', 'WORKFLOW.md', 'CURSOR_PLUGIN_OPERATIONS.md', 'CODEX_PLUGIN_OPERATIONS.md', 'PLUGIN_DISTRIBUTION.md', 'INCIDENT-HOTFIX.md', 'RELEASE_CONFIDENCE.md', 'BLOG_STYLE_GUIDE.md', 'DOCS-AUDIT.md', 'DESIGN-STATUS.md', 'WORKFLOW_HARDENING_SPRINT.md'];
const USER = ['README.md', 'INDEX.md', 'GUIDE.md', 'CLI-REFERENCE.md', 'README-DETAILS.md', 'host-compatibility.md', 'SECURITY-MODEL.md', 'THREAT_MODEL.md', 'SECURITY-BASELINE.md', 'SECURITY-AUDIT-2026-12-15.md', 'CLAUDE_DESKTOP_EXTENSION.md', 'HOW-WE-KNOW-IT-WORKS.md', 'ENFORCEMENT-COVERAGE.md', 'policy-recipes.md', 'OBSIDIAN_SETUP.md', 'legal/PRIVACY_POLICY.md', 'legal/TERMS_OF_SERVICE.md', 'legal/SECURITY_AND_INCIDENT.md', 'legal/TRADEMARK_AND_IP.md'];
const USER_DIRS = ['guides', 'learn', 'integrations', 'explanation', 'context-engineering', 'policy-packs'];

// False statements found by reading the doc. Each deducts only while its text is still present.
const MANUAL = [
  { file: 'docs/GUIDE.md', re: /\|\s*⚠️ Warn \+ log\s*\|[^\n]*forced pushes/, deduct: 25, note: 'said force-push only warns; the default gate denies it' },
  { file: 'docs/GUIDE.md', re: /checks that hooks are registered, the lesson store is\s+writable/, deduct: 15, note: 'said doctor checks hook registration; doctor audits runtime isolation and bootstrap files' },
  { file: 'docs/GUIDE.md', re: /self-improving/, deduct: 15, note: 'called ThumbGate self-improving (banned claim)' },
  { file: 'docs/GUIDE.md', re: /thumbgate@1\.35\.0/, deduct: 10, note: 'pinned a manual config to 1.35.0, 66 releases old' },
  { file: 'docs/GUIDE.md', re: /capture down "/, deduct: 5, note: 'used a capture syntax the CLI help does not document' },
  { file: 'docs/learn/claude-code-guardrails.md', re: /every matched rule hard-blocks/, deduct: 20, note: 'said strict mode hard-blocks every rule; a single-thumb rule still warns' },
  { file: 'docs/learn/claude-code-guardrails.md', re: /memory\.db/, deduct: 10, note: 'named .thumbgate/memory.db; the lesson index is lessons.sqlite' },
  { file: 'docs/guides/vlt-registry-governance.md', re: /npx thumbgate gate-templates/, deduct: 10, note: 'told users to run a CLI command that does not exist' },
  { file: 'docs/MCP_AUTONOMOUS_SETUP.md', re: /Gmail MCP Server/, deduct: 30, note: 'a maintainer\'s personal Gmail and GitHub MCP setup, listed in the index as the MCP setup doc' },
  { file: 'docs/INDEX.md', re: /MCP_AUTONOMOUS_SETUP\.md\)\s*\|\s*MCP stdio and autonomous setup/, deduct: 10, note: 'pointed MCP setup at an internal personal setup doc' },
  { file: 'README.md', re: /NIST compliant|prevent prompt injection/, deduct: 5, note: 'banned phrases (in a disclaimer)' },
  { file: 'docs/THREAT_MODEL.md', re: /NIST compliant|recommended by CrowdStrike|prevent prompt injection/, deduct: 5, note: 'banned phrases (in a disclaimer)' },
  { file: 'docs/agents/embeddinggemma-multimodal-firewall.md', re: /ThumbGate establishes a \*\*unified, local-first multimodal infrastructure firewall/, deduct: 25, note: 'describes an EmbeddingGemma 2 firewall as ThumbGate\'s; the shipped default embedding model is Xenova/all-MiniLM-L6-v2 (scripts/local-model-profile.js), and the model facts quoted have no source' },
  { file: 'docs/README-DETAILS.md', re: /github\.com\/IgorGanapolsky\/ThumbGate-Core/, deduct: 5, note: 'linked a private repo (404 for readers)' },
];

function argValue(name) {
  const hit = process.argv.find((a) => a.startsWith('--' + name + '='));
  return hit ? hit.slice(name.length + 3) : null;
}

function category(file) {
  const p = file.replace(/^docs\//, '');
  const top = p.split('/')[0];
  if (file === 'docs/README.md') return 'user';
  if (HISTORICAL.some((h) => file.startsWith(h))) return 'design';
  if (INTERNAL_FILES.includes(p) || INTERNAL_DIRS.includes(top)) return 'internal';
  if (RECEIPT_DIRS.includes(top) || p === 'VERIFICATION_EVIDENCE.md') return 'receipt';
  if (USER.includes(p) || USER_DIRS.includes(top)) return 'user';
  if (CONTRIB.includes(p) || top === 'agents' || top === 'ops' || top === 'legal') return top === 'legal' ? 'user' : 'contributor';
  return 'technical note';
}

const FENCE = /^(\s*)(BTBT{2,}|~{3,})[^\n]*\n[\s\S]*?^\1\2[^\S\n]*$/gm.source.replace(/BT/g, BT);
const FENCE_RE = () => new RegExp(FENCE, 'gm');
const SPAN_RE = () => new RegExp(BT + '([^' + BT + '\\n]+)' + BT, 'g');

function codeParts(text) {
  const parts = [];
  for (const m of text.matchAll(FENCE_RE())) parts.push(m[0]);
  for (const m of text.replace(FENCE_RE(), '').matchAll(SPAN_RE())) parts.push(m[1]);
  return parts;
}

function stripCode(text) {
  return text.replace(FENCE_RE(), (m) => m.replace(/[^\n]/g, ' ')).replace(SPAN_RE(), (m) => ' '.repeat(m.length));
}

const CMD_RE = /(?:\bnpx[ \t]+(?:(?:-y|--yes)[ \t]+)?(?:--package[= ]\S+[ \t]+)?thumbgate(?:@[\w.^~-]+)?|\bnode[ \t]+(?:\.\/)?bin\/cli\.js|(?:^|&&|\|\||;|\||\$\()[ \t]*(?:\$[ \t]+)?thumbgate)[ \t]+([a-z][a-z0-9:-]*)([^\n|;&]*)/gm;

function loadContext(root) {
  const { knownCommandNames } = require('./generate-cli-reference.js');
  const schema = require(path.join(root, 'scripts', 'cli-schema.js')).CLI_COMMANDS;
  let cliSrc = fs.readFileSync(path.join(root, 'bin', 'cli.js'), 'utf8');
  // flags parsed by the scripts a command dispatches to count as real
  try { cliSrc += '\n' + execFileSync('git', ['grep', '-h', '-o', '-E', "['\"`]--?[a-z][a-z0-9-]+", '--', 'scripts', 'bin', 'src', 'adapters'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).replace(/['"`]-?/g, ''); } catch { /* none */ }
  // generic parsers: args.foo, options['foo-bar'] and friends
  try {
    const keys = execFileSync('git', ['grep', '-h', '-o', '-E', "(args|options|opts|flags|argv)(\\.[a-zA-Z][a-zA-Z0-9]*|\\[['\"][a-z][a-z0-9-]*['\"]\\])", '--', 'scripts', 'bin', 'src', 'adapters'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    for (const k of new Set(keys.split('\n'))) {
      const name = k.replace(/^[a-z]+(\.|\[['"])/, '').replace(/['"]\]$/, '');
      if (name) cliSrc += '\n--' + name + '\n--' + name.replace(/[A-Z]/g, (ch) => '-' + ch.toLowerCase());
    }
  } catch { /* none */ }
  const flagsByCmd = new Map();
  for (const c of schema) for (const n of [c.name, ...(c.aliases || [])]) flagsByCmd.set(n, new Set((c.flags || []).map((f) => f.name)));
  let envs = new Set();
  try {
    const out = execFileSync('git', ['grep', '-h', '-o', '-E', 'THUMBGATE_[A-Z0-9_]+', '--', '.', ':!docs', ':!*.md'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    envs = new Set(out.split('\n').filter(Boolean));
  } catch { /* none */ }
  const offer = require(path.join(root, 'scripts', 'commercial-offer.js'));
  let banned = [];
  try { banned = (require(path.join(root, 'scripts', 'product-facts.js')).loadFacts().bannedClaims || []).map((b) => ({ re: new RegExp(b.pattern, 'i'), why: b.why })); } catch { /* older checkout */ }
  let designStatus = '';
  if (fs.existsSync(path.join(root, 'docs', 'DESIGN-STATUS.md'))) designStatus = fs.readFileSync(path.join(root, 'docs', 'DESIGN-STATUS.md'), 'utf8');
  return {
    known: knownCommandNames(root), flagsByCmd, cliSrc, envs, banned, designStatus,
    linked: linkedDocs(root),
    pro: new Set([offer.PRO_MONTHLY_PRICE_DOLLARS, offer.PRO_ANNUAL_PRICE_DOLLARS].map(String)),
    team: new Set([offer.TEAM_MONTHLY_PRICE_DOLLARS, offer.TEAM_ANNUAL_PRICE_DOLLARS].filter(Boolean).map(String)),
  };
}

function linkedDocs(root) {
  const linked = new Set();
  const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\n').filter((f) => /\.(md|js|json|html|yml|yaml|sh)$/.test(f) && !f.startsWith('node_modules/') && f !== 'CHANGELOG.md' && !f.endsWith('knowledge-index.json'));
  const docs = new Set(files.filter((f) => f.startsWith('docs/') && f.endsWith('.md')));
  for (const f of files) {
    let text;
    try { text = fs.readFileSync(path.join(root, f), 'utf8'); } catch { continue; }
    if (text.length > 2000000) continue;
    for (const m of text.matchAll(/\]\(\s*<?([^)\s>#?]+)/g)) {
      if (/^[a-z]+:/i.test(m[1])) continue;
      const rel = path.posix.normalize(path.posix.join(path.posix.dirname(f), m[1]));
      if (rel !== f) linked.add(rel), linked.add(rel.replace(/\/$/, ''));
    }
    for (const m of text.matchAll(/docs\/[A-Za-z0-9_./-]+\.md/g)) if (m[0] !== f) linked.add(m[0]);
  }
  // a folder link counts for the files in it
  for (const d of docs) { const dir = path.posix.dirname(d); if (linked.has(dir) || linked.has(dir + '/')) linked.add(d); }
  return linked;
}

const BANNED_WORDING = [/\bNIST[- ]compliant\b/i, /\bCrowdStrike[- ]recommended\b|\brecommended by CrowdStrike\b/i, /\bprevents? prompt injections?\b/i];
const CLAIM_RE = /\b\d{1,3}(?:\.\d+)?\s?%|\b\d[\d,]*\+?\s+(?:customers|paying users|teams|companies|installs|downloads)\b|\btrusted by\b|\bSOC ?2\b|\bHIPAA\b|\bISO ?27001\b/gi;

// a Pro plan of another product (Colab Pro, Cursor Pro) is not a ThumbGate price
const OTHER_BRAND = /(?:Colab|Cursor|Copilot|Claude|ChatGPT|OpenAI|Gemini|Vercel|Supabase|Netlify|Arize|LangSmith|Codex|Windsurf|Replit|Perplexity|Google|GitHub|Notion|Linear|Slack)/;
const OTHER_PRO = /(?:Colab|Cursor|Copilot|Claude|ChatGPT|OpenAI|Gemini|Vercel|Supabase|Netlify|Arize|LangSmith|Codex|Windsurf|Replit|Perplexity|Google|GitHub|Notion|Linear|Slack)\s+Pro\b/;

function auditFile(root, file, ctx, urlStatus) {
  const text = fs.readFileSync(path.join(root, file), 'utf8');
  const cat = category(file);
  const historical = HISTORICAL.some((h) => file.startsWith(h));
  const f = { file, category: cat, words: (text.match(/\S+/g) || []).length, findings: [], counts: {} };
  let score = 100;
  const take = (key, each, cap, n) => { const d = Math.min(cap, each * n); score -= d; return d; };
  // links
  const prose = stripCode(text);
  const badLinks = [];
  let links = 0;
  for (const m of prose.matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
    const t = m[1];
    if (/^(?:[a-z][a-z0-9+.-]*:|#|\/\/)/i.test(t)) continue;
    links += 1;
    let clean = t.split('#')[0].split('?')[0];
    try { clean = decodeURI(clean); } catch { /* keep */ }
    if (!clean) continue;
    const abs = clean.startsWith('/') ? path.join(root, clean) : path.join(root, path.dirname(file), clean);
    if (!fs.existsSync(abs)) badLinks.push(t);
  }
  f.counts.links = (links - badLinks.length) + '/' + links;
  if (badLinks.length) { take('links', 10, 40, badLinks.length); f.findings.push(badLinks.length + ' broken link(s): ' + badLinks.slice(0, 3).join(', ')); }
  // commands and flags
  const cmds = new Set(); const badCmds = new Set(); const badFlags = new Set();
  for (const part of codeParts(text)) {
    for (const m of part.matchAll(CMD_RE)) {
      const c = m[1];
      if (['is', 'and', 'or', 'the', 'to', 'in', 'on', 'for', 'with'].includes(c)) continue;
      cmds.add(c);
      if (!ctx.known.has(c)) { badCmds.add(c); continue; }
      for (const fm of (m[2] || '').matchAll(/(?:^|\s)--([a-z][a-z0-9-]*)/g)) {
        const flag = fm[1];
        const known = ctx.flagsByCmd.get(c);
        if ((known && known.has(flag)) || ctx.cliSrc.includes('--' + flag) || ['help', 'json', 'yes', 'version'].includes(flag)) continue;
        badFlags.add(c + ' --' + flag);
      }
    }
  }
  f.counts.commands = (cmds.size - badCmds.size) + '/' + cmds.size;
  if (badCmds.size) {
    if (!historical) take('cmd', 10, 30, badCmds.size);
    f.findings.push((historical ? 'names ' : '') + badCmds.size + ' CLI command(s) that do not exist: ' + [...badCmds].slice(0, 3).join(', '));
  }
  if (badFlags.size) {
    if (!historical) take('flag', 5, 15, badFlags.size);
    f.findings.push('unknown flag(s): ' + [...badFlags].slice(0, 3).join(', '));
  }
  // paths
  const paths = new Set();
  for (const m of text.matchAll(new RegExp(BT + '((?:\\.?[\\w@-]+/)+[\\w.-]+\\.(?:js|cjs|mjs|json|md|sh|py|ts|yml|yaml|toml|html))(?::\\d+)?' + BT, 'g'))) paths.add(m[1]);
  const badPaths = [...paths].filter((p) => !/^~|^\.thumbgate\/|^\.claude\/settings\.local|\$|<|\*/.test(p) && !fs.existsSync(path.join(root, p)) && !fs.existsSync(path.join(root, path.dirname(file), p)));
  f.counts.paths = (paths.size - badPaths.length) + '/' + paths.size;
  if (badPaths.length) { take('paths', historical ? 1 : 3, historical ? 5 : 15, badPaths.length); f.findings.push(badPaths.length + ' repo path(s) not found: ' + badPaths.slice(0, 3).join(', ')); }
  // env vars
  const envs = new Set(text.match(/\bTHUMBGATE_[A-Z0-9_]+\b/g) || []);
  const badEnv = [...envs].filter((e) => !ctx.envs.has(e));
  f.counts.env = (envs.size - badEnv.length) + '/' + envs.size;
  if (badEnv.length) { if (!historical) take('env', 5, 15, badEnv.length); f.findings.push(badEnv.length + ' env var(s) no code reads: ' + badEnv.slice(0, 3).join(', ')); }
  // prices
  const flat = text.replace(/\s+/g, ' ');
  const badPrices = [];
  for (const m of flat.matchAll(/(.{0,30})\bPro\b[^.$]{0,60}?\$(\d+(?:\.\d{2})?)\s*(?:\/|per |a )\s*(?:mo|month|yr|year)\b/g)) if (!OTHER_BRAND.test(m[0]) && !(OTHER_PRO.test(flat) && !/ThumbGate/.test(m[0])) && !ctx.pro.has(m[2].replace(/\.00$/, ''))) badPrices.push('Pro $' + m[2]);
  for (const m of flat.matchAll(/\bTeam\b[^.$]{0,60}?\$(\d+(?:[–-]\d+)?(?:\.\d{2})?)\s*(?:\/|per |a )\s*(?:user|seat)/g)) if (!ctx.team.has(m[1].replace(/\.00$/, ''))) badPrices.push('Team $' + m[1]);
  f.counts.prices = badPrices.length ? badPrices.length + ' wrong' : 'ok';
  if (badPrices.length) { take('price', 15, 30, badPrices.length); f.findings.push('price(s) that differ from commercial-offer.js: ' + badPrices.slice(0, 3).join(', ')); }
  // wording and banned claims
  const bannedHits = BANNED_WORDING.filter((re) => re.test(text)).length + ctx.banned.filter((b) => b.re.test(text)).length;
  if (bannedHits && file !== 'docs/DOCS-AUDIT.md') { take('banned', 20, 40, bannedHits); f.findings.push(bannedHits + ' banned claim(s) or phrase(s)'); }
  // private or local URLs
  if (/docs\.google\.com\/document\/d\/|\]\(\/Users\/|file:\/\/\/Users\//.test(text)) { score -= 15; f.findings.push('links a private Google Doc or a local /Users path'); }
  // live URLs
  const urls = [...new Set((text.match(/https?:\/\/[^\s)<>\]"'`]+/g) || []).map((u) => u.replace(/[.,;:]+$/, '')))];
  let brokenUrls = [];
  if (urlStatus) brokenUrls = urls.filter((u) => /^(404|410|5\d\d)$/.test(String(urlStatus[u] || '')) && !/example|evil|attacker|localhost|127\.0\.0\.1|XXX|github\.com\/(?:x|unknown|owner|org|user)\/|\/\/api\./.test(u));
  f.counts.urls = urlStatus ? (urls.length - brokenUrls.length) + '/' + urls.length : String(urls.length);
  if (brokenUrls.length) { take('urls', 5, 20, brokenUrls.length); f.findings.push(brokenUrls.length + ' URL(s) returned 404/410/5xx: ' + brokenUrls.slice(0, 2).join(', ')); }
  // unsourced claims (a number or compliance word on a line with no link)
  if (cat === 'user' || cat === 'technical note') {
    let unsourced = 0;
    for (const line of text.split('\n')) if (CLAIM_RE.test(line) && !/\]\(|https?:\/\//.test(line)) unsourced += 1, CLAIM_RE.lastIndex = 0; else CLAIM_RE.lastIndex = 0;
    if (unsourced) { take('claims', 2, 10, unsourced); f.findings.push(unsourced + ' line(s) with a metric or compliance claim and no source link'); }
  }
  // design status
  if (file.startsWith('docs/designs/') && !file.startsWith('docs/designs/reviews/')) {
    const base = path.basename(file);
    if (!/Implementation status:/.test(text) && !ctx.designStatus.includes('[' + base + ']')) { score -= 25; f.findings.push('no implementation status: a reader cannot tell whether it shipped'); }
  }
  // orphans: nothing in the repo links to or names this doc
  if (ctx.linked && !ctx.linked.has(file) && !file.startsWith('docs/designs/reviews/') && !/\/reviews\//.test(file) && cat !== 'receipt' && file !== 'docs/README.md') { score -= 10; f.findings.push('orphan: no doc, index or code links to it'); }
  // manual findings
  for (const m of MANUAL) if (m.file === file && m.re.test(text)) { score -= m.deduct; f.findings.push(m.note); }
  if (cat === 'internal') { score = Math.min(score, 35); f.findings.push('internal business or ops material in the public product docs'); }
  f.grade = Math.max(1, Math.min(100, Math.round(score)));
  return f;
}

function listFiles(root) {
  const out = execFileSync('git', ['ls-files', '--', 'docs'], { cwd: root, encoding: 'utf8' }).split('\n');
  return out.filter((f) => f.endsWith('.md') && fs.existsSync(path.join(root, f)));
}

async function checkUrls(urls, cacheFile) {
  const cache = cacheFile && fs.existsSync(cacheFile) ? JSON.parse(fs.readFileSync(cacheFile, 'utf8')) : {};
  const todo = urls.filter((u) => !(u in cache) && !/example|evil|attacker|localhost|127\.0\.0\.1|\$|\{|<|XXX/.test(u));
  let i = 0;
  async function worker() {
    while (i < todo.length) {
      const u = todo[i++];
      try {
        const res = await fetch(u, { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(15000), headers: { 'user-agent': 'Mozilla/5.0 (thumbgate-docs-audit)', range: 'bytes=0-1024' } });
        cache[u] = res.status;
      } catch { cache[u] = 0; }
    }
  }
  await Promise.all(Array.from({ length: 16 }, worker));
  if (cacheFile) fs.writeFileSync(cacheFile, JSON.stringify(cache, null, 1));
  return cache;
}

function mean(list) { return list.length ? Math.round(list.reduce((a, b) => a + b, 0) / list.length) : 0; }
function weighted(rows) { const w = rows.reduce((a, r) => a + r.words, 0); return w ? Math.round(rows.reduce((a, r) => a + r.grade * r.words, 0) / w) : 0; }

function summarize(rows) {
  const byCat = {};
  for (const r of rows) (byCat[r.category] ||= []).push(r);
  return {
    files: rows.length,
    overall: mean(rows.map((r) => r.grade)),
    wordWeighted: weighted(rows),
    userFacing: mean((byCat.user || []).map((r) => r.grade)),
    byCategory: Object.fromEntries(Object.entries(byCat).map(([k, v]) => [k, { files: v.length, grade: mean(v.map((r) => r.grade)) }])),
  };
}

async function run({ root, checkUrlsFlag, urlCache }) {
  const ctx = loadContext(root);
  const files = listFiles(root);
  let urlStatus = null;
  if (checkUrlsFlag || urlCache) {
    const all = new Set();
    for (const f of files) for (const u of fs.readFileSync(path.join(root, f), 'utf8').match(/https?:\/\/[^\s)<>\]"'`]+/g) || []) all.add(u.replace(/[.,;:]+$/, ''));
    urlStatus = checkUrlsFlag ? await checkUrls([...all], urlCache) : JSON.parse(fs.readFileSync(urlCache, 'utf8'));
  }
  const rows = files.map((f) => auditFile(root, f, ctx, urlStatus));
  return { generatedOn: new Date().toISOString().slice(0, 10), summary: summarize(rows), rows };
}

function cell(t) { return String(t).replace(/\|/g, '/').replace(/\n/g, ' '); }

function renderMarkdown(now, before, extra = {}) {
  const b = new Map((before ? before.rows : []).map((r) => [r.file, r]));
  const lines = [
    '# Docs audit',
    '',
    '<!-- Generated by scripts/docs-audit.js. Regenerate: node scripts/docs-audit.js --write --before=<before.json> --url-cache=<urls.json> -->',
    '',
    'Every Markdown file in docs/, graded 1 to 100 by script on ' + now.generatedOn + '. "Before" is the tag archive/docs-pre-cleanup-2026-12-15 (main before this cleanup); "now" is this commit.',
    '',
    '## Overall',
    '',
    '| | Before | Now |',
    '| --- | --- | --- |',
    '| Files graded | ' + (before ? before.summary.files : '-') + ' | ' + now.summary.files + ' |',
    '| Overall grade (mean of files) | ' + (before ? before.summary.overall : '-') + ' | ' + now.summary.overall + ' |',
    '| Word-weighted grade | ' + (before ? before.summary.wordWeighted : '-') + ' | ' + now.summary.wordWeighted + ' |',
    '| User-facing docs | ' + (before ? before.summary.userFacing : '-') + ' | ' + now.summary.userFacing + ' |',
  ];
  for (const [k, v] of Object.entries(now.summary.byCategory)) lines.push('| ' + k + ' (' + v.files + ' files) | ' + (before && before.summary.byCategory[k] ? before.summary.byCategory[k].grade : '-') + ' | ' + v.grade + ' |');
  lines.push('', '## How a file is graded', '',
    'Start at 100. Broken relative link -10 each (max -40). CLI command that bin/cli.js does not route -10 each (max -30), unknown flag -5 (max -15). Backticked repo path that does not exist -3 each (max -15; -1, max -5, in design records). THUMBGATE_ env var no code reads -5 each (max -15). Pro or Team price that differs from scripts/commercial-offer.js -15 each (max -30). Banned phrase (NIST compliant, CrowdStrike recommended, prevents prompt injection) or a claim banned in config/product-facts.json -20 each (max -40). Link to a private Google Doc or a local /Users path -15. URL that returns 404, 410 or 5xx -5 each (max -20). In user-facing docs and technical notes, a line with a percentage, a customer count or a compliance word and no source link -2 each (max -10). Design record without an implementation status -25. A doc that no other doc, index or code links to (an orphan) -10. Manual findings (a false statement found by reading) as listed in scripts/docs-audit.js. Internal business or ops material in the public docs is capped at 35.',
    '',
    'What the script cannot see: whether prose that passes these checks is true. A file at 100 has no detectable rot, not a proven-correct text. Commands and flags inside design records are reported but not penalized, because records describe what was planned at the time.',
    '');
  if (extra.removed) lines.push('## Removed from docs/ in this cleanup (' + extra.removed.length + ' files)', '', 'Git history and the archive tag keep them.', '', extra.removed.map((f) => '- ' + f).join('\n'), '');
  if (extra.archived) lines.push('## Moved to docs/archive/ (' + extra.archived.length + ' files)', '', extra.archived.map((f) => '- ' + f).join('\n'), '');
  if (extra.keptInternal) lines.push('## Internal material still in docs/ because code reads it', '', 'Removing these needs a change to the tests or scripts that read them. Each is graded at 35 or less until then.', '', extra.keptInternal.map((f) => '- ' + f).join('\n'), '');
  lines.push('## Per file', '', '| File | Category | Before | Now | Commands ok | Links ok | Paths ok | Env ok | URLs ok | Findings now |', '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  const rows = [...now.rows].sort((x, y) => x.grade - y.grade || x.file.localeCompare(y.file));
  for (const r of rows) {
    const p = b.get(r.file);
    lines.push('| ' + cell(r.file.replace(/^docs\//, '')) + ' | ' + r.category + ' | ' + (p ? p.grade : 'new') + ' | ' + r.grade + ' | ' + r.counts.commands + ' | ' + r.counts.links + ' | ' + r.counts.paths + ' | ' + r.counts.env + ' | ' + r.counts.urls + ' | ' + cell(r.findings.join('; ') || 'none') + ' |');
  }
  lines.push('');
  return lines.join('\n');
}

if (require.main === module) {
  (async () => {
    const root = path.resolve(argValue('root') || path.join(__dirname, '..'));
    const report = await run({ root, checkUrlsFlag: process.argv.includes('--check-urls'), urlCache: argValue('url-cache') });
    const jsonOut = argValue('json');
    if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify(report, null, 1));
    if (process.argv.includes('--write')) {
      const beforePath = argValue('before');
      const before = beforePath ? JSON.parse(fs.readFileSync(beforePath, 'utf8')) : null;
      const extraPath = argValue('extra');
      const extra = extraPath ? JSON.parse(fs.readFileSync(extraPath, 'utf8')) : {};
      fs.writeFileSync(path.join(root, 'docs', 'DOCS-AUDIT.md'), renderMarkdown(report, before, extra));
    }
    console.log(JSON.stringify(report.summary));
  })().catch((err) => { console.error(err); process.exit(1); });
}

module.exports = { run, auditFile, category, renderMarkdown, summarize };
