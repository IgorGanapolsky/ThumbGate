#!/usr/bin/env node
'use strict';
/**
 * Docs drift check: fails when docs or site copy contradict the gate code, name a removed feature,
 * link the retired Railway host, or show a stale release number.
 *
 * Why: on 1 Dec 2026 the homepage, /guide, README and llm-context still described the pre-1.59.0
 * posture (a second thumbs-down "makes it a hard deny"; force-push "only warns"), the install page
 * listed releases 20 to 32 versions old, and 27 user-facing files linked the retired Railway host.
 * Igor: "we need routines on this in our CI/cd, so that I don't have to keep reminding you".
 *
 *   node scripts/docs-drift-check.js           # repo surfaces (run by npm test via tests/docs-drift-check.test.js)
 *   node scripts/docs-drift-check.js --live    # also crawl thumbgate.ai and the public listings
 *   node scripts/docs-drift-check.js --json    # machine-readable findings
 *   node scripts/docs-drift-check.js --report=drift.md   # markdown report (the daily workflow files it as an issue)
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OLD_HOST = 'thumbgate-production.up.railway.app';
const SITE = process.env.THUMBGATE_DRIFT_SITE || 'https://thumbgate.ai';

// Files people and answer engines read. Historical records (CHANGELOG, dated evidence and audit
// docs, docs/archive) are left alone on purpose: they describe what was true then.
const SURFACE_GLOBS = [
  'README.md', 'docs/GUIDE.md', 'SKILL.md', 'AGENTS.md', 'CLAUDE.md', 'GEMINI.md', 'SECURITY.md',
  '.well-known', 'public', 'skills', 'plugins', 'adapters', 'docs/guides', 'docs/INDEX.md', 'docs/README.md',
];
const SURFACE_EXT = new Set(['.md', '.html', '.txt', '.json', '.yaml', '.yml', '.js', '.ts', '.kt']);
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', 'vendor', 'test-results']);
// Pages that quote the retired host or old releases on purpose.
const ALLOW_FILES = new Set([
  'public/release-notes/thumbgate-1-28-0.md',
]);

function currentVersion() {
  return require(path.join(ROOT, 'package.json')).version;
}

function minorOf(version) {
  const [major, minor] = String(version).split('.').map(Number);
  return major * 1000 + minor;
}

function hardBlockGates() {
  // Read the set from source instead of requiring gates-engine (it loads config and state).
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'gates-engine.js'), 'utf8');
  const match = src.match(/const DEFAULT_HARD_BLOCK_GATE_IDS = new Set\(\[([\s\S]*?)\]\);/);
  if (!match) throw new Error('docs-drift-check: DEFAULT_HARD_BLOCK_GATE_IDS not found in scripts/gates-engine.js');
  return new Set([...match[1].matchAll(/'([^']+)'/g)].map((m) => m[1]));
}

/**
 * Rules derived from the gate code. A rule only applies while the code it guards says so, so a
 * future change back to "thumbs-down blocks by default" turns the matching rule off instead of
 * flagging correct copy.
 */
function buildRules(version = currentVersion(), gates = hardBlockGates()) {
  const rules = [];
  const thumbsDownBlocks = gates.has('thumbs-down-hold') || [...gates].some((g) => g.startsWith('auto-'));
  if (!thumbsDownBlocks) {
    rules.push({
      id: 'thumbs-down-blocks-claim',
      why: 'Since 1.59.0 thumbs-down holds and learned rules warn by default (DEFAULT_HARD_BLOCK_GATE_IDS has neither).',
      patterns: [
        /second (?:one|thumbs-down|👎)[^.\n]{0,80}(?:hard deny|hard-deny|blocks it|is denied|denies it|deny rule)/i,
        /makes? (?:it )?a (?:hard )?deny rule/i,
        /denied even after "?go ahead/i,
        /Denied from the second thumbs-down/i,
        /ThumbGate refuses that same action/i,
      ],
    });
  }
  if (gates.has('force-push')) {
    rules.push({
      id: 'catastrophic-warn-claim',
      why: 'force-push, git reset --hard and rm -rf on home or root hard-block by default.',
      patterns: [
        /downgrading everything else/i,
        /(?:rm -rf-class|force-push)(?:(?!den|block)[^.;\n]){0,80}(?:to a warning|warns? by default)/i,
      ],
    });
  }
  rules.push({
    id: 'removed-feature',
    why: 'The HALO trace optimizer was removed in 1.59.0.',
    patterns: [/halo[- ]trace[- ]optimi[sz]er/i, /thumbgate halo\b/i],
  });
  rules.push({
    id: 'old-host',
    why: `${OLD_HOST} is the retired Railway host; link ${SITE}.`,
    patterns: [new RegExp(OLD_HOST.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))],
  });
  const current = minorOf(version);
  rules.push({
    id: 'stale-new-in-label',
    why: `"New in X.Y" labels older than three minor releases are stale (current ${version}).`,
    test(line) {
      const out = [];
      for (const m of line.matchAll(/New in v?(\d+\.\d+)(?:\.\d+)?/gi)) {
        if (current - minorOf(`${m[1]}.0`) > 3) out.push(m[0]);
      }
      return out;
    },
  });
  rules.push({
    id: 'stale-latest-version',
    why: `A "latest version" claim must name the current release (${version}).`,
    test(line) {
      const out = [];
      for (const m of line.matchAll(/latest(?: [\w-]+){0,3}(?: version)? (?:is|=|:)\s*`?v?(\d+\.\d+\.\d+)`?/gi)) {
        if (m[1] !== version) out.push(m[0]);
      }
      return out;
    },
  });
  return rules;
}

function walk(rel, out) {
  const abs = path.join(ROOT, rel);
  if (!fs.existsSync(abs)) return out;
  const stat = fs.statSync(abs);
  if (stat.isFile()) {
    if (SURFACE_EXT.has(path.extname(rel))) out.push(rel);
    return out;
  }
  for (const name of fs.readdirSync(abs)) {
    if (SKIP_DIRS.has(name)) continue;
    walk(path.join(rel, name), out);
  }
  return out;
}

function surfaceFiles() {
  const files = [];
  for (const g of SURFACE_GLOBS) walk(g, files);
  return [...new Set(files)].map((f) => f.split(path.sep).join('/')).filter((f) => !ALLOW_FILES.has(f)).sort();
}

function scanText(text, where, rules) {
  const findings = [];
  const lines = text.split('\n');
  lines.forEach((line, i) => {
    for (const rule of rules) {
      const hits = rule.test
        ? rule.test(line)
        : rule.patterns.map((p) => (line.match(p) || [])[0]).filter(Boolean);
      for (const hit of hits) {
        findings.push({ rule: rule.id, where, line: i + 1, excerpt: hit.slice(0, 160), why: rule.why });
      }
    }
  });
  return findings;
}

function checkRelativeLinks(file, text) {
  if (path.extname(file) !== '.md') return [];
  const findings = [];
  const dir = path.dirname(path.join(ROOT, file));
  text.split('\n').forEach((line, i) => {
    for (const m of line.matchAll(/\]\(([^)\s#]+)(?:#[^)]*)?\)/g)) {
      const target = m[1];
      if (/^[a-z]+:/i.test(target) || target.startsWith('/') || target.startsWith('<')) continue;
      if (!fs.existsSync(path.join(dir, decodeURI(target)))) {
        findings.push({ rule: 'dead-relative-link', where: file, line: i + 1, excerpt: target, why: 'Linked file does not exist.' });
      }
    }
  });
  return findings;
}

function checkRepo({ version = currentVersion(), files = surfaceFiles() } = {}) {
  const rules = buildRules(version);
  const findings = [];
  for (const file of files) {
    const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
    findings.push(...scanText(text, file, rules), ...checkRelativeLinks(file, text));
  }
  return findings;
}

async function fetchText(url) {
  const res = await fetch(url, { redirect: 'follow', headers: { 'user-agent': 'thumbgate-docs-drift-check' } });
  return { status: res.status, text: res.status === 200 ? await res.text() : '' };
}

async function fetchJson(url, init) {
  const res = await fetch(url, init);
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return res.json();
}

async function listingVersions() {
  const out = {};
  const tryGet = async (name, fn) => { try { out[name] = await fn(); } catch (e) { out[name] = `error: ${e.message}`; } };
  await tryGet('npm', async () => (await fetchJson('https://registry.npmjs.org/thumbgate/latest')).version);
  await tryGet('health', async () => (await fetchJson(`${SITE}/health`)).version);
  await tryGet('openVsx', async () => (await fetchJson('https://open-vsx.org/api/IgorGanapolsky/thumbgate')).version);
  await tryGet('mcpRegistry', async () => {
    // The search endpoint pages at 30 versions, so ask for the latest directly.
    const d = await fetchJson('https://registry.modelcontextprotocol.io/v0/servers/io.github.IgorGanapolsky%2Fthumbgate/versions/latest');
    return d.server?.version || 'none marked latest';
  });
  await tryGet('vsCodeMarketplace', async () => {
    const d = await fetchJson('https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json;api-version=7.1-preview.1' },
      body: JSON.stringify({ filters: [{ criteria: [{ filterType: 7, value: 'IgorGanapolsky.thumbgate' }] }], flags: 914 }),
    });
    return d.results[0].extensions[0].versions[0].version;
  });
  return out;
}

// npm is frozen at 1.93.0 on purpose (npmjs banned the package, Igor 2026-12-23), so npm and the MCP
// Registry entry that points at it are reported but never compared with the live release.
// True when version a is older than b (x.y.z). A store that is AHEAD of the site (published before the daily deploy) is not stale.
function isBehind(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) < (pb[i] || 0);
  }
  return false;
}

const FROZEN_SURFACES = new Set(['npm', 'mcpRegistry']);
const COMMUNITY_MARKETPLACE_URL = 'https://raw.githubusercontent.com/anthropics/claude-plugins-community/main/.claude-plugin/marketplace.json';
const REPO_SLUG = 'IgorGanapolsky/ThumbGate';
// Public directory pages we listed on by hand. Each must load, name ThumbGate and carry no retired link.
// Their own "version" text is scanned from GitHub and lags, so it is shown but never fails the check.
const DIRECTORY_PAGES = [
  ['Valters IT', 'https://www.valtersit.com/it-projects/thumbgate'],
  ['OctoHall', 'https://octohall.com/agents/thumbgate'],
  ['AI Agents Listing', 'https://aiagentslisting.com/mcp/thumbgate'],
  ['Tool Index', 'https://toolindex.net/tools/thumbgate'],
];

/** Pure: community marketplace entries that point at this repo, from the parsed marketplace.json. */
function communityEntries(marketplace) {
  return (marketplace.plugins || []).filter((p) => {
    const src = typeof p.source === 'string' ? p.source : (p.source && (p.source.url || p.source.repo)) || '';
    return src.includes(REPO_SLUG) || String(p.homepage || '').includes(REPO_SLUG);
  });
}

/** Claude community marketplace: pinned sha, the version at that sha, and the entry's copy and homepage. */
async function checkCommunityMarketplace(expected, rules) {
  const findings = [];
  const rows = [];
  const marketplace = await fetchJson(COMMUNITY_MARKETPLACE_URL);
  const entries = communityEntries(marketplace);
  if (!entries.length) {
    findings.push({ rule: 'listing-missing', where: 'claude-plugins-community', line: 0, excerpt: 'no entry', why: `No entry pointing at ${REPO_SLUG}.` });
  }
  for (const e of entries) {
    const sha = e.source && e.source.sha;
    const where = `claude-plugins-community:${e.name}`;
    let pinned = 'unpinned';
    if (sha) {
      try {
        const rawBase = `https://raw.githubusercontent.com/${REPO_SLUG}/${sha}`;
        const plugin = await fetchJson(`${rawBase}/.claude-plugin/plugin.json`).catch(() => fetchJson(`${rawBase}/plugins/claude-codex-bridge/.claude-plugin/plugin.json`));
        pinned = plugin.version || 'no version in plugin.json';
      } catch (err) {
        pinned = `error: ${err.message}`;
      }
    }
    rows.push({ entry: e.name, sha: sha ? sha.slice(0, 7) : 'none', version: pinned });
    // The bridge plugin carries its own version, so only the main entry is compared with the release.
    if (e.name === 'thumbgate' && (!/^\d+\.\d+\.\d+$/.test(pinned) || isBehind(pinned, expected))) {
      findings.push({ rule: 'listing-version', where, line: 0, excerpt: `${pinned} @ ${sha ? sha.slice(0, 7) : 'none'}`, why: `Pinned plugin is not the live release ${expected}. Update it at claude.ai/directory/manage.` });
    }
    findings.push(...scanText(`${e.description || ''}\n${e.homepage || ''}`, where, rules));
  }
  return { findings, rows };
}

async function checkDirectoryPages(rules) {
  const findings = [];
  const rows = [];
  for (const [name, url] of DIRECTORY_PAGES) {
    let page;
    try { page = await fetchText(url); } catch (e) { page = { status: `error ${e.message}`, text: '' }; }
    rows.push({ name, url, status: page.status });
    if (page.status !== 200) {
      findings.push({ rule: 'dead-listing', where: url, line: 0, excerpt: String(page.status), why: `${name} listing does not return 200.` });
      continue;
    }
    if (!/thumbgate/i.test(page.text)) findings.push({ rule: 'dead-listing', where: url, line: 0, excerpt: 'no ThumbGate text', why: `${name} page loads but does not name ThumbGate.` });
    findings.push(...scanText(pageText(page.text), url, rules));
    if (page.text.includes(OLD_HOST)) findings.push({ rule: 'old-host', where: url, line: 0, excerpt: OLD_HOST, why: `${name} still links the retired host.` });
  }
  return { findings, rows };
}

function pageText(html) {
  return html
    .replace(/<script\b[\s\S]*?<\/script\b[^>]*>|<style\b[\s\S]*?<\/style\b[^>]*>/gi, ' ')
    .replace(/<\/(p|li|h[1-6]|tr|div|pre)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&middot;/g, '·').replace(/&amp;/g, '&')
    .replace(/[ \t]+/g, ' ');
}

async function checkLive({ version } = {}) {
  const findings = [];
  const versions = await listingVersions();
  // The live site is the reference: a store listing is stale when it trails what thumbgate.ai runs.
  const expected = String(versions.health).startsWith('error:') ? version : versions.health;
  for (const [name, v] of Object.entries(versions)) {
    if (String(v).startsWith('error:')) {
      findings.push({ rule: 'listing-version', where: name, line: 0, excerpt: String(v), why: 'Listing could not be read.' });
    } else if (!FROZEN_SURFACES.has(name) && name !== 'health' && isBehind(v, expected)) {
      findings.push({ rule: 'listing-version', where: name, line: 0, excerpt: String(v), why: `Live release is ${expected}.` });
    }
  }
  const rules = buildRules(expected);
  let community = { findings: [], rows: [] };
  try {
    community = await checkCommunityMarketplace(expected, rules);
  } catch (e) {
    community.findings.push({ rule: 'listing-version', where: 'claude-plugins-community', line: 0, excerpt: `error: ${e.message}`, why: 'Claude community marketplace could not be read.' });
  }
  const directories = await checkDirectoryPages(rules);
  findings.push(...community.findings, ...directories.findings);
  let sitemap;
  try {
    sitemap = await fetchText(`${SITE}/sitemap.xml`);
  } catch (e) {
    sitemap = { status: `error ${e.message}`, text: '' };
  }
  const urls = [...sitemap.text.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
  if (!urls.length) findings.push({ rule: 'sitemap', where: `${SITE}/sitemap.xml`, line: 0, excerpt: `HTTP ${sitemap.status}`, why: 'No URLs in sitemap.' });
  const extra = ['/llm-context.md', '/llms.txt', '/.well-known/llms.txt'].map((p) => SITE + p);
  const queue = [...new Set([...urls, ...extra])];
  const internalLinks = new Set();
  const workers = Array.from({ length: 8 }, async () => {
    while (queue.length) {
      const url = queue.shift();
      let page;
      try { page = await fetchText(url); } catch (e) { page = { status: `error ${e.message}`, text: '' }; }
      if (page.status !== 200) {
        findings.push({ rule: 'dead-page', where: url, line: 0, excerpt: String(page.status), why: 'Listed page does not return 200.' });
        continue;
      }
      findings.push(...scanText(url.endsWith('.md') || url.endsWith('.txt') ? page.text : pageText(page.text), url, rules)
        .filter((f) => f.rule !== 'old-host'));
      if (page.text.includes(OLD_HOST)) {
        findings.push({ rule: 'old-host', where: url, line: 0, excerpt: OLD_HOST, why: `Link ${SITE} instead.` });
      }
      for (const m of page.text.matchAll(/href="(\/[^"#?]*)/g)) internalLinks.add(m[1]);
    }
  });
  await Promise.all(workers);
  const links = [...internalLinks];
  const linkWorkers = Array.from({ length: 8 }, async () => {
    while (links.length) {
      const p = links.shift();
      try {
        const res = await fetch(SITE + p, { redirect: 'manual', method: 'GET' });
        if (res.status >= 400) findings.push({ rule: 'dead-link', where: SITE + p, line: 0, excerpt: String(res.status), why: 'Internal link is broken.' });
      } catch (e) {
        findings.push({ rule: 'dead-link', where: SITE + p, line: 0, excerpt: e.message, why: 'Internal link failed.' });
      }
    }
  });
  await Promise.all(linkWorkers);
  return { findings, versions, community: community.rows, directories: directories.rows, pages: urls.length, links: internalLinks.size };
}

function toMarkdown({ findings, versions, community, directories, pages, links, version }) {
  const lines = [`Docs drift check for ThumbGate ${version}.`, ''];
  if (versions) {
    lines.push(`Live: ${pages} sitemap pages and ${links} internal links checked.`, '');
    lines.push('| Surface | Version |', '|---|---|');
    for (const [k, v] of Object.entries(versions)) lines.push(`| ${k} | ${v}${FROZEN_SURFACES.has(k) ? ' (frozen on purpose, not compared)' : ''} |`);
    lines.push('');
    if (community && community.length) {
      lines.push('| Claude community entry | Pinned sha | Version at sha |', '|---|---|---|');
      for (const r of community) lines.push(`| ${r.entry} | ${r.sha} | ${r.version} |`);
      lines.push('');
    }
    if (directories && directories.length) {
      lines.push('| Directory page | HTTP |', '|---|---|');
      for (const r of directories) lines.push(`| ${r.name} | ${r.status} |`);
      lines.push('');
    }
  }
  if (!findings.length) {
    lines.push('No drift found.');
    return lines.join('\n');
  }
  lines.push(`${findings.length} finding(s):`, '', '| Rule | Where | Excerpt | Why |', '|---|---|---|---|');
  for (const f of findings) {
    const where = f.line ? `${f.where}:${f.line}` : f.where;
    lines.push(`| ${f.rule} | \`${where}\` | ${String(f.excerpt).replace(/\\/g, '\\\\').replace(/\|/g, '\\|')} | ${f.why} |`);
  }
  return lines.join('\n');
}

async function main(argv = process.argv.slice(2)) {
  const live = argv.includes('--live');
  const json = argv.includes('--json');
  const reportArg = argv.find((a) => a.startsWith('--report='));
  const version = currentVersion();
  const result = { version, findings: checkRepo({ version }) };
  if (live) {
    try {
      const liveResult = await checkLive({ version });
      Object.assign(result, liveResult, { findings: [...result.findings, ...liveResult.findings] });
    } catch (e) {
      // Still write the report, so the daily workflow files an issue when production is unreachable.
      result.findings.push({ rule: 'live-check-error', where: SITE, line: 0, excerpt: e.message, why: 'The live crawl failed before it finished.' });
    }
  }
  const md = toMarkdown(result);
  if (reportArg) fs.writeFileSync(reportArg.slice('--report='.length), md + '\n');
  console.log(json ? JSON.stringify(result, null, 2) : md);
  return result.findings.length ? 1 : 0;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (err) => { console.error(err); process.exitCode = 2; });
}

module.exports = { buildRules, hardBlockGates, scanText, checkRepo, checkRelativeLinks, surfaceFiles, checkLive, toMarkdown, communityEntries, isBehind, OLD_HOST };
