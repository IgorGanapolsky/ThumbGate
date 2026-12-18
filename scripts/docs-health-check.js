#!/usr/bin/env node
'use strict';
/**
 * Docs health check: a fast, offline test that keeps docs/ from rotting again.
 *
 * Fails when
 *   1. a relative Markdown link in docs/ (or the root README) points at a file that does not exist;
 *   2. a doc outside the design records names a CLI command, in a code span or code block, that
 *      bin/cli.js does not route (`npx thumbgate nosuch`);
 *   3. a user-facing doc (README.md, docs/README.md and every doc it links to) states a Pro or Team
 *      price, or a free-tier learned-rule count, that differs from scripts/commercial-offer.js and
 *      scripts/rate-limiter.js, which config/product-facts.json renders from;
 *   4. a doc says ThumbGate is NIST compliant, CrowdStrike recommended, or prevents prompt injection,
 *      or a user-facing doc makes a claim banned in config/product-facts.json;
 *   5. docs/CLI-REFERENCE.md is out of date with the CLI.
 *
 * Historical records may link a consumed .changeset/ release note (check 1), and are exempt from check 2 because they describe what was planned at the time:
 * docs/designs, docs/decisions, docs/adr, docs/research, docs/specs. docs/archive is exempt from all
 * checks. No network: run scripts/docs-audit.js for URL checks.
 *
 *   node scripts/docs-health-check.js          # exit 1 on any problem
 *   node scripts/docs-health-check.js --json
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const HISTORICAL = ['docs/designs/', 'docs/decisions/', 'docs/adr/', 'docs/research/', 'docs/specs/'];
const EXEMPT = ['docs/archive/', 'docs/DOCS-AUDIT.md'];
const BANNED_WORDING = [
  { re: /\bNIST[- ]compliant\b/i, why: 'ThumbGate has no NIST certification; do not say NIST compliant' },
  { re: /\bCrowdStrike[- ]recommended\b|\brecommended by CrowdStrike\b/i, why: 'CrowdStrike has not recommended ThumbGate' },
  { re: /\bprevents? prompt injections?\b/i, why: 'ThumbGate limits what an injected agent can do; it does not prevent prompt injection' },
];

function listDocs(root) {
  let files;
  try {
    files = execFileSync('git', ['ls-files', '--', 'docs', 'README.md'], { cwd: root, encoding: 'utf8' }).split('\n');
  } catch {
    files = walk(root, 'docs').concat(fs.existsSync(path.join(root, 'README.md')) ? ['README.md'] : []);
  }
  return files.filter((f) => f.endsWith('.md') && fs.existsSync(path.join(root, f)) && !EXEMPT.some((p) => f === p || f.startsWith(p)));
}

function walk(root, dir) {
  const out = [];
  const abs = path.join(root, dir);
  if (!fs.existsSync(abs)) return out;
  for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
    const rel = path.posix.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(root, rel));
    else out.push(rel);
  }
  return out;
}

const FENCE = /^(\s*)(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1\2[^\S\n]*$/gm;

function stripCode(text) {
  return text.replace(FENCE, (m) => m.replace(/[^\n]/g, ' ')).replace(/`[^`\n]+`/g, (m) => ' '.repeat(m.length));
}

function codeParts(text) {
  const parts = [];
  for (const m of text.matchAll(FENCE)) parts.push(m[0]);
  const noFence = text.replace(FENCE, '');
  for (const m of noFence.matchAll(/`([^`\n]+)`/g)) parts.push(m[1]);
  return parts;
}

function lineOf(text, index) {
  return text.slice(0, index).split('\n').length;
}

function checkLinks(root, file, text) {
  const problems = [];
  const prose = stripCode(text);
  const re = /\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g;
  for (const m of prose.matchAll(re)) {
    const target = m[1];
    if (/^(?:[a-z][a-z0-9+.-]*:|#|\/\/)/i.test(target)) continue;
    const clean = decodeURI(target.split('#')[0].split('?')[0]);
    if (!clean) continue;
    const abs = clean.startsWith('/') ? path.join(root, clean) : path.join(root, path.dirname(file), clean);
    // A release consumes .changeset/*.md into CHANGELOG.md, so a historical record that linked its
    // release note loses the target at the next release. Editing the record would void its design stamp.
    if (HISTORICAL.some((p) => file.startsWith(p)) && path.relative(root, abs).split(path.sep)[0] === '.changeset') continue;
    if (!fs.existsSync(abs)) problems.push({ file, line: lineOf(prose, m.index), check: 'link', detail: 'missing link target ' + target });
  }
  return problems;
}

// npx thumbgate X and node bin/cli.js X anywhere on a line; a bare thumbgate X only where a shell
// command starts (line start, after a prompt, &&, ||, ;, | or $( ), so "npm view thumbgate dist-tags" is not read as a command.
const CMD_RE = /(?:\bnpx[ \t]+(?:(?:-y|--yes)[ \t]+)?(?:--package[= ]\S+[ \t]+)?thumbgate(?:@[\w.^~-]+)?|\bnode[ \t]+(?:\.\/)?bin\/cli\.js|(?:^|&&|\|\||;|\||\$\()[ \t]*(?:\$[ \t]+)?thumbgate)[ \t]+([a-z][a-z0-9:-]*)/gm;
const NOT_COMMANDS = new Set(['is', 'and', 'or', 'the', 'to', 'in', 'on', 'for', 'with', 'will', 'can', 'does', 'did', 'was', 'has', 'then', 'if', 'as', 'at', 'by', 'from', 'that', 'it']);

function checkCommands(file, text, known) {
  if (HISTORICAL.some((p) => file.startsWith(p))) return [];
  const problems = [];
  for (const part of codeParts(text)) {
    for (const m of part.matchAll(CMD_RE)) {
      const cmd = m[1];
      if (NOT_COMMANDS.has(cmd) || known.has(cmd)) continue;
      problems.push({ file, line: lineOf(text, Math.max(0, text.indexOf(part))), check: 'cli', detail: 'unknown CLI command: thumbgate ' + cmd });
    }
  }
  return problems;
}

function userFacingSet(root) {
  const set = new Set(['README.md', 'docs/README.md']);
  const index = path.join(root, 'docs', 'README.md');
  if (!fs.existsSync(index)) return set;
  const text = fs.readFileSync(index, 'utf8');
  const archiveAt = text.search(/^##\s+Design archive/im);
  const scoped = archiveAt === -1 ? text : text.slice(0, archiveAt);
  for (const m of stripCode(scoped).matchAll(/\]\(([^)\s#]+)(?:#[^)]*)?\)/g)) {
    if (/^[a-z]+:/i.test(m[1])) continue;
    const rel = path.posix.normalize(path.posix.join('docs', m[1]));
    if (rel.endsWith('.md')) set.add(rel);
  }
  return set;
}

function loadCommerce(root) {
  const facts = require(path.join(root, 'scripts', 'product-facts.js'));
  const offer = require(path.join(root, 'scripts', 'commercial-offer.js'));
  const c = facts.commerce();
  return {
    pro: { mo: String(offer.PRO_MONTHLY_PRICE_DOLLARS), yr: String(offer.PRO_ANNUAL_PRICE_DOLLARS) },
    team: { mo: String(offer.TEAM_MONTHLY_PRICE_DOLLARS), yr: offer.TEAM_ANNUAL_PRICE_DOLLARS ? String(offer.TEAM_ANNUAL_PRICE_DOLLARS) : null },
    freeRules: String(c.freeRules),
    banned: (facts.loadFacts().bannedClaims || []).map((b) => ({ re: new RegExp(b.pattern, 'i'), why: b.why })),
  };
}

function checkPrices(file, text, commerce) {
  const problems = [];
  const flat = text.replace(/\s+/g, ' ');
  // An offer can list several prices ("$19/mo or $149/yr"); every one of them is checked.
  const AMOUNT = '\\$\\d+(?:\\.\\d{2})?\\s*';
  const PERIOD = '(?:\\/|per |a )\\s*(?:mo|month|yr|year)\\b';
  const SEAT = '(?:\\/|per |a )\\s*(?:user|seat)(?:\\s*(?:\\/|per |a )\\s*(?:mo|month|yr|year)\\b)?';
  const JOIN = '[^.$]{0,20}?'; // "or", ", billed", "(" and similar between the amounts of one offer
  const proRe = new RegExp('\\bPro\\b[^.$]{0,60}?(' + AMOUNT + PERIOD + '(?:' + JOIN + AMOUNT + PERIOD + ')*)', 'g');
  const teamRe = new RegExp('\\bTeam\\b[^.$]{0,60}?(' + AMOUNT + SEAT + '(?:' + JOIN + AMOUNT + SEAT + ')*)', 'g');
  for (const [label, re, allowed] of [['Pro', proRe, commerce.pro], ['Team', teamRe, commerce.team]]) {
    for (const m of flat.matchAll(re)) {
      // each amount is checked against the price for its own billing period
      for (const a of m[1].matchAll(/\$(\d+(?:\.\d{2})?)([^$]*)/g)) {
        const v = a[1].replace(/\.00$/, '');
        const period = /\b(?:yr|year|annual(?:ly)?)\b/i.test(a[2]) ? 'yr' : 'mo';
        const want = allowed[period];
        if (v !== want) problems.push({ file, check: 'price', detail: label + ' ' + (period === 'yr' ? 'annual' : 'monthly') + ' price $' + v + ' does not match $' + want + ': "' + m[0].slice(0, 90) + '"' });
      }
    }
  }
  const freeRe = /\bFree\b[^.]{0,60}?\b(\d+)\s+(?:active\s+)?(?:learned\s+)?rules\b/gi;
  for (const m of flat.matchAll(freeRe)) {
    if (m[1] !== commerce.freeRules) problems.push({ file, check: 'price', detail: 'free tier says ' + m[1] + ' rules, code allows ' + commerce.freeRules + ': "' + m[0].slice(0, 90) + '"' });
  }
  return problems;
}

function checkWording(file, text, banned, userFacing) {
  const problems = [];
  for (const b of BANNED_WORDING) {
    const m = text.match(b.re);
    if (m) problems.push({ file, line: lineOf(text, m.index), check: 'claim', detail: b.why + ': "' + m[0] + '"' });
  }
  if (userFacing) {
    for (const b of banned) {
      const m = text.match(b.re);
      if (m) problems.push({ file, line: lineOf(text, m.index), check: 'claim', detail: b.why + ': "' + m[0] + '"' });
    }
  }
  return problems;
}

function checkDocs({ root = ROOT, files } = {}) {
  const { knownCommandNames, render, OUT } = require(path.join(root, 'scripts', 'generate-cli-reference.js'));
  const known = knownCommandNames(root);
  const commerce = loadCommerce(root);
  const userFacing = userFacingSet(root);
  const list = files || listDocs(root);
  const problems = [];
  for (const file of list) {
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    problems.push(...checkLinks(root, file, text));
    problems.push(...checkCommands(file, text, known));
    const uf = userFacing.has(file);
    if (uf) problems.push(...checkPrices(file, text, commerce));
    problems.push(...checkWording(file, text, commerce.banned, uf));
  }
  const ref = path.join(root, path.relative(ROOT, OUT));
  if (!fs.existsSync(ref) || fs.readFileSync(ref, 'utf8') !== render(root)) {
    problems.push({ file: 'docs/CLI-REFERENCE.md', check: 'cli', detail: 'out of date: run node scripts/generate-cli-reference.js' });
  }
  return { ok: problems.length === 0, files: list.length, userFacing: [...userFacing].sort(), problems };
}

if (require.main === module) {
  const started = Date.now();
  const report = checkDocs();
  if (process.argv.includes('--json')) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } else {
    for (const p of report.problems) console.error(p.file + (p.line ? ':' + p.line : '') + '  [' + p.check + '] ' + p.detail);
    console.log('docs health: ' + report.files + ' files, ' + report.userFacing.length + ' user-facing, ' + report.problems.length + ' problems (' + (Date.now() - started) + ' ms)');
  }
  process.exit(report.ok ? 0 : 1);
}

module.exports = { checkDocs, checkLinks, checkCommands, checkPrices, checkWording, userFacingSet, stripCode };
