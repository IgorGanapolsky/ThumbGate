#!/usr/bin/env node
'use strict';

/**
 * One source of truth for ThumbGate's public product facts.
 *
 * config/product-facts.json holds the capability table (situation, default verdict, strict-mode verdict, plan,
 * status, version), the four standard terms (Warning, Denied, Strict mode, Advisory), runtimes, what Pro adds and
 * what is not shipped. Prices come from scripts/commercial-offer.js and free-tier limits from
 * scripts/rate-limiter.js, so no number is typed twice.
 *
 * This script renders those facts into every block marked
 *   <!-- product-facts:NAME:start --> ... <!-- product-facts:NAME:end -->
 * in the files listed in SURFACES, and scans the public buyer surfaces for claims the facts say are false.
 *
 *   node scripts/product-facts.js --write   rewrite every marked block
 *   node scripts/product-facts.js --check   exit 1 when a block differs or a banned claim appears
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const FACTS_PATH = path.join(ROOT, 'config', 'product-facts.json');

// file -> blocks it must carry. A listed block that is missing from its file fails --check.
const SURFACES = {
  'public/index.html': ['capability-table-home', 'runtimes-note', 'telemetry-short', 'pro-charge', 'home-faq', 'home-faq-jsonld'],
  'public/pricing.html': ['plans', 'pro-charge'],
  'public/guide.html': ['faq-jsonld', 'terms', 'capability-table', 'telemetry', 'faq'],
  // Static guides are not server templates, so their prices are written in as numbers.
  'public/guides/thumbgate-questions-answered.html': ['faq-jsonld', 'faq', 'terms', 'capability-table'],
  'README.md': ['listing-coverage'],
  'docs/README-DETAILS.md': ['facts-md'],
  'docs/mcp-hub-submission.md': ['listing-coverage'],
  'plugins/vscode-extension/README.md': ['listing-coverage'],
  'public/llm-context.md': ['facts-md'],
  '.well-known/llms.txt': ['facts-txt'],
};

// Numbers that live in code (free-tier limits) are written as {name} in the facts and filled in here, so a limit
// change in scripts/rate-limiter.js reaches every generated sentence at once.
function loadFacts(c = commerce()) {
  const raw = fs.readFileSync(FACTS_PATH, 'utf8').replace(/\{(freeRules|freeThumbsDaily|freeThumbsTotal|trialDays)\}/g, (_, key) => String(c[key]));
  return JSON.parse(raw);
}

function commerce() {
  const offer = require('./commercial-offer');
  const limits = require('./rate-limiter');
  return {
    monthly: offer.PRO_MONTHLY_PRICE_DOLLARS,
    annual: offer.PRO_ANNUAL_PRICE_DOLLARS,
    trialDays: limits.TRIAL_DAYS,
    freeRules: limits.FREE_TIER_MAX_GATES,
    freeThumbsDaily: limits.FREE_TIER_LIMITS.capture_feedback.daily,
    freeThumbsTotal: limits.FREE_TIER_LIMITS.capture_feedback.lifetime,
  };
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function toPlain(html) {
  return String(html).replace(/<\/?code>/g, '');
}

function assertSafeHtml(html, where) {
  const stripped = String(html).replace(/<\/?code>/g, '');
  if (/[<>]/.test(stripped)) throw new Error(`${where}: only <code> markup is allowed in product facts`);
  return html;
}

// The daily limit sits in scripts/rate-limiter.js and is asked only by the routes named here. The prompt hook (typed
// thumbs) and the local MCP tool never ask it, so "2 thumbs a day" alone is not true.
function freeThumbsSentence(c) {
  const total = Number.isFinite(c.freeThumbsTotal) ? ` (${c.freeThumbsTotal} in total)` : '';
  return `Typed thumbs and the local MCP tool have no daily limit; the command line, VS Code, local server and hosted connector save ${c.freeThumbsDaily} a day${total}.`;
}

function freeLimitSentence(c) {
  return `Installs on your own machine start with ${c.trialDays} days of full Pro, no card (CI runners start on Free). After that, Free keeps ${c.freeRules} active learned rules. ${freeThumbsSentence(c)}`;
}

function proPriceSentence(c) {
  // HTML pages are server templates: the server fills the configured price in at request time.
  if (c.templated) return `Pro is $${c.monthly}/month for one developer.`;
  return `Pro is $${c.monthly}/month or $${c.annual}/year for one developer.`;
}

function renderCapabilityTable(facts, only = null) {
  const picked = only ? facts.capabilities.filter((row) => only.includes(row.id)) : facts.capabilities;
  const rows = picked.map((row) => {
    const situation = assertSafeHtml(row.situation, `capability ${row.id}`);
    const def = assertSafeHtml(row.default, `capability ${row.id}`);
    const strict = assertSafeHtml(row.strict, `capability ${row.id}`);
    const status = row.status === 'Next release' ? ` <small>(next release)</small>` : '';
    return `<tr data-capability="${escapeHtml(row.id)}"><th>${situation}${status}</th><td>${def}</td><td>${strict}</td></tr>`;
  });
  return [
    '<table class="compare">',
    `<caption>What ThumbGate does in Claude Code. Checked through the real PreToolUse hook on ${escapeHtml(facts.verifiedOn)}. The page footer shows the current release.</caption>`,
    '<thead><tr><th>Situation</th><th>Default install</th><th>Strict mode</th></tr></thead>',
    '<tbody>',
    ...rows,
    '</tbody>',
    '</table>',
  ].join('\n');
}

function renderRuntimesNote(facts) {
  return `<p class="hero-note">${facts.runtimes.map((r) => `<strong>${escapeHtml(r.name)}</strong>: ${escapeHtml(r.level)}.`).join(' ')} Advisory means it does not guarantee a stop.</p>`;
}

function renderTerms(facts) {
  return [
    '<dl class="product-terms">',
    ...facts.terms.map((t) => `<dt>${escapeHtml(t.term)}</dt><dd>${escapeHtml(t.meaning)}</dd>`),
    '</dl>',
  ].join('\n');
}

function renderPlans(facts, c) {
  const row = (label, free, pro) => `<tr><th>${label}</th><td>${free}</td><td>${pro}</td></tr>`;
  return [
    '<table class="compare">',
    `<caption>Free and Pro, from the license checks in the code (verified ${escapeHtml(facts.verifiedOn)})</caption>`,
    '<thead><tr><th>Feature</th><th>Free</th><th>Pro</th></tr></thead>',
    '<tbody>',
    ...facts.freeIncludes.map((item) => row(escapeHtml(item), 'Yes', 'Yes')),
    row('Learned rules that stay active', String(c.freeRules), 'All'),
    row('Thumbs saved', `After the first ${c.trialDays} days of full Pro (automatic on your machine, no card; CI starts on Free): ${freeThumbsSentence(c)}`, 'Unlimited on every route'),
    ...facts.proOnly.filter((item) => !/^Unlimited/.test(item)).map((item) => row(escapeHtml(item), 'No', 'Yes')),
    '</tbody>',
    '</table>',
    `<p>${escapeHtml(proPriceSentence(c))} Not shipped in any plan: ${escapeHtml(facts.notShipped.join(', ').toLowerCase())}. ${escapeHtml(facts.teamOffer)}</p>`,
  ].join('\n');
}

function capability(facts, id) {
  const row = facts.capabilities.find((r) => r.id === id);
  if (!row) throw new Error(`product-facts: capability ${id} is missing`);
  return row;
}

function whenShipped(row) {
  return row.status === 'Next release' ? ` (from the release ${row.since})` : '';
}

function thumbsDownAnswer(facts) {
  const down = capability(facts, 'thumbed-down');
  const backtested = capability(facts, 'backtested-check');
  const reworded = capability(facts, 'reworded');
  return [
    `${toPlain(down.situation)}: ${down.default}${whenShipped(down)}.`,
    `${toPlain(backtested.situation)}: ${backtested.default}.`,
    `${toPlain(reworded.situation)}: ${toPlain(reworded.default)}`,
  ].join(' ');
}

function faqEntries(facts, c) {
  const denied = facts.capabilities.filter((r) => /^Denied\b/.test(r.default) && r.status === 'Shipped').map((r) => toPlain(r.situation));
  const advisory = facts.runtimes.filter((r) => r.level === 'Advisory').map((r) => r.name);
  return [
    {
      q: 'What does ThumbGate deny on a fresh install?',
      a: `${denied.join('; ')}. These are denied before they run, in every plan.`,
    },
    {
      q: 'Does a thumbs-down block the command next time?',
      a: thumbsDownAnswer(facts),
    },
    {
      q: 'What only warns?',
      a: `${facts.capabilities.filter((r) => r.default === 'Warning' && r.status === 'Shipped').map((r) => toPlain(r.situation)).join('; ')}: a Warning by default. ${facts.terms.find((t) => t.id === 'warning').meaning} Strict mode denies these instead.`,
    },
    {
      q: 'What does strict mode change?',
      a: `${facts.terms.find((t) => t.id === 'strict').meaning} Built-in checks that warn by default, such as npm publish, are Denied.`,
    },
    {
      q: 'Which agents does ThumbGate enforce in?',
      a: `${facts.runtimes.filter((r) => r.level !== 'Advisory').map((r) => `${r.name}: ${r.level}`).join('. ')}. ${advisory.join(', ')}: Advisory only.`,
    },
    {
      q: 'What is free and what does Pro add?',
      a: `${freeLimitSentence(c)} ${proPriceSentence(c)} Pro adds ${facts.proOnly.map((p) => (/^[A-Z][a-z]/.test(p) ? p.charAt(0).toLowerCase() + p.slice(1) : p)).join(', ')}. Not shipped in any plan: ${facts.notShipped.join(', ').toLowerCase()}.`,
    },
    {
      q: 'What leaves my machine?',
      a: facts.telemetry,
    },
    {
      q: 'Can my team share rules?',
      a: `Yes, for teams on a Team plan or pilot. ${facts.teamOffer} Not shipped in any plan: ${facts.notShipped.join(', ').toLowerCase()}.`,
    },
  ];
}

function renderFaqJsonLd(facts, c) {
  const entries = faqEntries(facts, c);
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: entries.map((e) => ({ '@type': 'Question', name: e.q, acceptedAnswer: { '@type': 'Answer', text: e.a } })),
  };
  const json = JSON.stringify(jsonLd, null, 2).replace(/</g, '\\u003c');
  return `<script type="application/ld+json">\n${json}\n</script>`;
}

// The visible twin of renderFaqJsonLd: the same entries, so the markup can never say what the page does not.
function renderFaq(facts, c) {
  const entries = faqEntries(facts, c);
  return [
    '<section id="facts-faq">',
    '<h2>Questions, answered from the product facts</h2>',
    ...entries.map((e) => `<h3>${escapeHtml(e.q)}</h3>\n<p>${escapeHtml(e.a)}</p>`),
    '</section>',
  ].join('\n');
}

// Facts hold a small, fixed HTML subset (<code> only). Markdown and plain text get backticks instead.
function toMarkdown(html) {
  return String(html).replace(/<code>/g, '`').replace(/<\/code>/g, '`');
}

function sentence(text) {
  const t = String(text).trim();
  return /[.!?]$/.test(t) ? t : `${t}.`;
}

// The four homepage questions. Answers are built from the facts, so the page and its FAQPage JSON-LD cannot drift.
function homeFaqEntries(facts, c) {
  const enforcing = facts.runtimes.filter((r) => r.level !== 'Advisory').map((r) => `${r.name}: ${r.level}`);
  const advisory = facts.runtimes.filter((r) => r.level === 'Advisory').map((r) => r.name);
  return [
    { q: 'What is free?', a: `The MIT local CLI: every default Denied check, learned rules from your thumbs-downs, and the local dashboard. ${freeLimitSentence(c)}` },
    { q: 'What does Pro add?', a: `${facts.proOnly.join('. ')}. ${proPriceSentence(c)} Denying catastrophic commands stays free.` },
    { q: 'What does ThumbGate not do?', a: `It does not catch every rewording of a command you thumbed down: reordered flags and common rewordings get a warning, but a different tool or a path built at run time can get through. It does not contain damage like a sandbox, and it does not retrain the model. Not shipped in any plan: ${facts.notShipped.join(', ').toLowerCase()}.` },
    { q: 'Which agents does it enforce in?', a: `${enforcing.join('. ')}. ${advisory.join(', ')}: Advisory, so a stop is not guaranteed.` },
  ];
}

function renderHomeFaq(facts, c) {
  return homeFaqEntries(facts, c)
    .map((e) => `<div class="faq-item"><button class="faq-q" type="button" aria-expanded="false">${escapeHtml(e.q)}</button><div class="faq-a">${escapeHtml(e.a)}</div></div>`)
    .join('\n');
}

function renderHomeFaqJsonLd(facts, c) {
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: homeFaqEntries(facts, c).map((e) => ({ '@type': 'Question', name: e.q, acceptedAnswer: { '@type': 'Answer', text: e.a } })),
  };
  return `<script type="application/ld+json">${JSON.stringify(jsonLd).replace(/</g, '\\u003c')}</script>`;
}

// What the buyer pays today and at renewal, side by side. No discount is assumed, and the copy says so.
function renderProCharge(c) {
  const lines = c.templated
    ? [`<li><strong>Price:</strong> ${c.label}. Without a promotion code, that is also the renewal price. Cancel any time.</li>`,
      '<li><strong>Refund:</strong> a full refund within 7 days of your first charge.</li>']
    : [`<li><strong>Price:</strong> $${c.monthly} a month or $${c.annual} a year. Without a promotion code, that is also the renewal price. Cancel any time.</li>`,
      '<li><strong>Refund:</strong> a full refund within 7 days of your first charge.</li>'];
  return ['<ul class="pro-charge">', ...lines, '</ul>'].join('\n');
}

function renderFactsMarkdown(facts, c) {
  const cell = (text) => toMarkdown(text).replace(/[\\|]/g, '\\$&');
  const lines = [
    `## Product facts (verified ${facts.verifiedOn}, npm ${facts.publishedVersion})`,
    '',
    `Generated from \`config/product-facts.json\` by \`scripts/product-facts.js\`. ${facts.oneLine}`,
    '',
    ...facts.terms.map((t) => `- **${t.term}**: ${t.meaning}`),
    '',
    '| Situation | Default install | Strict mode | Plan | Status |',
    '| --- | --- | --- | --- | --- |',
    ...facts.capabilities.map((r) => `| ${cell(r.situation)} | ${cell(r.default)} | ${cell(r.strict)} | ${cell(r.plan)} | ${cell(r.status)}${r.since ? ` (${cell(r.since)})` : ''} |`),
    '',
    '| Agent | How | Enforcement |',
    '| --- | --- | --- |',
    ...facts.runtimes.map((r) => `| ${cell(r.name)} | ${cell(r.how)} | ${cell(r.level)} |`),
    '',
    `**Free:** ${freeLimitSentence(c)} Includes: ${facts.freeIncludes.join('; ')}.`,
    '',
    `**Pro:** ${proPriceSentence(c)} Adds: ${facts.proOnly.join('; ')}.`,
    '',
    `**Not shipped in any plan:** ${facts.notShipped.join('; ')}.`,
    '',
    `**Teams:** ${facts.teamOffer}`,
    '',
    `**What leaves your machine:** ${facts.telemetry}`,
  ];
  return lines.join('\n');
}

function renderFactsText(facts, c) {
  return [
    `## Product facts (verified ${facts.verifiedOn}, npm ${facts.publishedVersion})`,
    '',
    facts.oneLine,
    '',
    ...facts.capabilities.map((r) => `- ${toPlain(r.situation)}${r.status === 'Next release' && !/next release/i.test(r.situation) ? ' (next release)' : ''}. Default: ${sentence(toPlain(r.default))} Strict mode: ${sentence(toPlain(r.strict))}`),
    '',
    ...facts.runtimes.map((r) => `- ${r.name}: ${r.level}`),
    '',
    `- ${freeLimitSentence(c)}`,
    `- ${proPriceSentence(c)} Adds: ${facts.proOnly.join('; ')}.`,
    `- Not shipped in any plan: ${facts.notShipped.join('; ')}.`,
    `- ${facts.teamOffer}`,
  ].join('\n');
}

function renderBlock(name, facts, c) {
  switch (name) {
    case 'capability-table': return renderCapabilityTable(facts);
    case 'terms': return renderTerms(facts);
    case 'plans': return renderPlans(facts, c);
    case 'faq': return renderFaq(facts, c);
    case 'faq-jsonld': return renderFaqJsonLd(facts, c);
    case 'runtimes-note': return renderRuntimesNote(facts);
    // The homepage shows the rows buyers ask about; the guide carries every row.
    case 'capability-table-home': return renderCapabilityTable(facts, facts.homeCapabilities);
    case 'home-faq': return renderHomeFaq(facts, c);
    case 'home-faq-jsonld': return renderHomeFaqJsonLd(facts, c);
    case 'pro-charge': return renderProCharge(c);
    case 'telemetry-short': return `<p class="hero-note">${escapeHtml(facts.telemetryShort)} <a href="/guide#telemetry">What is sent</a>.</p>`;
    case 'telemetry': return `<p class="hero-note">${escapeHtml(facts.telemetry)}</p>`;
    case 'facts-md': return renderFactsMarkdown(facts, c);
    case 'listing-coverage': return `${facts.listingCoverage} MCP-only clients are advisory. See the [host matrix](https://thumbgate.ai/host-matrix).`;
    case 'facts-txt': return renderFactsText(facts, c);
    default: throw new Error(`unknown product-facts block: ${name}`);
  }
}

function markers(name) {
  return { start: `<!-- product-facts:${name}:start -->`, end: `<!-- product-facts:${name}:end -->` };
}

function applyBlock(text, name, body) {
  const { start, end } = markers(name);
  const i = text.indexOf(start);
  const j = text.indexOf(end);
  if (i === -1 || j === -1 || j < i) return null;
  return `${text.slice(0, i + start.length)}\n${body}\n${text.slice(j)}`;
}

// A not-shipped item may be named only where a negation governs it. Three forms count:
//   "No team-shared rules", "without team-shared rules"   (negation right before the item)
//   "Not shipped in any plan: X, Y, Z"                     (a negated "shipped/available" lead-in ending in a colon list)
//   "X is not shipped", or a table row whose next cell is "Not shipped"
// Any other "no" or "not" in the sentence ("No extra setup: X on Pro", "X on Pro, not available elsewhere") does not count,
// and a sentence that also says the item is available somewhere ("not on Free, but available on Pro") always fails.
const AFFIRMED_AVAILABLE = /(?<!\b(?:not|no|never)\s+)(?<!n't\s+)\b(?:available|included|offered|shipped|ships|unlock(?:s|ed)?)\b/i;
const NEGATED_RIGHT_BEFORE = /\b(?:no|not|never|without)\s+$/i;
const NEGATED_LIST_LEAD = /\b(?:not|no|never)\b[^:|]*\b(?:shipped|available|included|offered|built)\b[^:|]*:[\s*_]*(?:[^:|]*[,;]\s*(?:and\s+|or\s+)?)?$/i;
const NEGATED_RIGHT_AFTER = /^\s*(?:is|are)\s+(?:not|never)\b|^\s*(?:isn't|aren't)\b/i;
const NEXT_CELL_NOT_SHIPPED = /^[^|]*\|[\s|]*not shipped\b/i;

function notShippedHits(facts, rel, text) {
  const hits = [];
  // Inline tags drop out; block tags become cell breaks so a table row reads "item | Not shipped" and never runs into its neighbours.
  const plain = text.replace(/<\/?(?:strong|em|b|i|code|a|span|abbr)\b[^>]*>/gi, '').replace(/<[^>]+>/g, ' | ');
  for (const item of facts.notShipped) {
    const re = new RegExp(`([^.!?\\n|]*?)\\b${item.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b([^.!?\\n]*)`, 'gi');
    for (const [sentence, before, after] of plain.matchAll(re)) {
      const governed = NEGATED_RIGHT_BEFORE.test(before) || NEGATED_LIST_LEAD.test(before)
        || NEGATED_RIGHT_AFTER.test(after) || NEXT_CELL_NOT_SHIPPED.test(after);
      const affirmed = AFFIRMED_AVAILABLE.test(`${before} ${after}`.replace(/\|/g, ' '));
      if (!governed || affirmed) {
        hits.push({ file: rel, match: sentence.replace(/\s*\|\s*/g, ' ').trim().slice(0, 120), why: `"${item}" is not shipped; name it only to say so` });
      }
    }
  }
  return hits;
}

function bannedClaimHits(facts, readText) {
  const hits = [];
  for (const rel of facts.bannedClaimSurfaces) {
    const text = readText(rel);
    if (text == null) continue;
    hits.push(...notShippedHits(facts, rel, text));
    for (const claim of facts.bannedClaims) {
      const re = new RegExp(claim.pattern, 'i');
      const m = text.match(re);
      if (m) hits.push({ file: rel, match: m[0], why: claim.why });
    }
  }
  return hits;
}

// Places that must repeat the positioning word for word. They are checked, never rewritten: each sits in markup or
// JSON with its own escaping, and a drifted copy is a decision for a person, not a regex.
function positioningProblems(facts, read) {
  const p = facts.positioning;
  const problems = [];
  const expect = (rel, needle, label) => {
    const text = read(rel);
    if (text == null) return problems.push(`${rel}: file missing`);
    if (!text.includes(needle)) problems.push(`${rel}: ${label} must be exactly "${needle}" (config/product-facts.json positioning)`);
    return null;
  };
  const html = (s) => escapeHtml(s).replace(/&quot;/g, '"');
  expect('public/index.html', `<h1>${html(p.headline)}</h1>`, 'hero <h1>');
  expect('public/index.html', `<title>${html(p.title)}</title>`, '<title>');
  expect('public/index.html', `<meta name="description" content="${escapeHtml(p.description)}">`, 'meta description');
  expect('public/index.html', html(p.lede), 'hero lede');
  const pkg = read('package.json');
  if (pkg != null && JSON.parse(pkg).description !== p.packageDescription) problems.push('package.json: description must equal positioning.packageDescription');
  return problems;
}

function run({ write = false, root = ROOT } = {}) {
  const c = commerce();
  const facts = loadFacts(c);
  const read = (rel) => {
    const p = path.join(root, rel);
    return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
  };
  const problems = [];
  for (const [rel, blocks] of Object.entries(SURFACES)) {
    let text = read(rel);
    if (text == null) { problems.push(`${rel}: file missing`); continue; }
    const before = text;
    // HTML pages carry the price placeholders the server fills (THUMBGATE_PRO_PRICE_DOLLARS); Markdown carries numbers.
    const priced = rel.endsWith('.html') && !rel.startsWith('public/guides/') ? { ...c, templated: true, monthly: '__PRO_PRICE_DOLLARS__', label: '__PRO_PRICE_LABEL__' } : c;
    for (const name of blocks) {
      const next = applyBlock(text, name, renderBlock(name, facts, priced));
      if (next == null) { problems.push(`${rel}: missing ${markers(name).start} ... ${markers(name).end}`); continue; }
      text = next;
    }
    if (text !== before) {
      if (write) fs.writeFileSync(path.join(root, rel), text);
      else problems.push(`${rel}: product-facts blocks are out of date (run node scripts/product-facts.js --write)`);
    }
  }
  problems.push(...positioningProblems(facts, read));
  for (const hit of bannedClaimHits(facts, read)) problems.push(`${hit.file}: banned claim "${hit.match}" (${hit.why})`);
  return problems;
}

module.exports = { positioningProblems, loadFacts, renderBlock, applyBlock, bannedClaimHits, faqEntries, commerce, run, SURFACES };

if (require.main === module) {
  const write = process.argv.includes('--write');
  const problems = run({ write });
  if (problems.length) {
    for (const p of problems) console.error(`product-facts: ${p}`);
    process.exit(1);
  }
  console.log(`product-facts: ${write ? 'written' : 'all surfaces agree'}`);
}
