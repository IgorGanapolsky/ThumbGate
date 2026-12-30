#!/usr/bin/env node
'use strict';

/**
 * generate-numbers-page.js — render public/numbers.html from first-party data.
 *
 * Why this exists (SEO 2026 rationale):
 *   Search engines — and the AI retrievers that sit on top of them — rank
 *   first-party, freshly-dated, extractable content higher than synthesized
 *   summaries. ThumbGate has operational data (configured gate counts, Bayes
 *   error rate) that should be published only with explicit caveats about what
 *   was observed versus what was merely configured. Block, warning, hours and
 *   savings totals are left out: the counters behind them mix calls that only
 *   got a warning with real blocks.
 *   Publishing those numbers as a structured, machine-liftable page with a
 *   visible "Updated:" stamp hits three ranking signals at once:
 *     1. First-party data (proprietary, not synthesized)
 *     2. Freshness (dateModified reflects actual regeneration)
 *     3. Extractability (JSON-LD Dataset + SoftwareApplication + Person)
 *
 * Data sources (all local, no network calls):
 *   - scripts/gate-stats.js       → configured gate inventory, Bayes error
 *   - package.json                → current version
 *
 * Output:
 *   public/numbers.html (static; regenerate via `npm run numbers:generate`)
 *
 * Determinism:
 *   Output is deterministic for a given (stats, version, date) tuple. The
 *   "Updated:" line uses the provided `now` date so tests can pin it.
 */

const fs = require('node:fs');
const path = require('node:path');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const OUTPUT_PATH = path.join(PROJECT_ROOT, 'public', 'numbers.html');

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatNumber(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '0';
  return n.toLocaleString('en-US');
}

function loadVersion() {
  const pkgPath = path.join(PROJECT_ROOT, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  return pkg.version || '0.0.0';
}

function collectStats() {
  // Lazy-require so tests that stub the data can inject their own values.
  const { calculateStats } = require('./gate-stats');

  return { gate: calculateStats() };
}

/**
 * Render the numbers.html body from injected data. Exposed for tests so
 * we don't have to read the filesystem to verify the template.
 *
 * @param {{
 *   version: string,
 *   nowIso: string,
 *   nowDate: string,
 *   gate: ReturnType<typeof import('./gate-stats').calculateStats>,
 * }} input
 * @returns {string} HTML document
 */
function renderNumbersPage(input) {
  const { version, nowIso, nowDate, gate } = input;

  const softwareLd = {
    '@context': 'https://schema.org',
    '@type': 'SoftwareApplication',
    name: 'ThumbGate',
    alternateName: 'thumbgate',
    applicationCategory: 'DeveloperApplication',
    operatingSystem: 'Cross-platform, Node.js >=18.18.0',
    softwareVersion: version,
    url: 'https://thumbgate.ai/numbers',
    dateModified: nowDate,
    creator: {
      '@type': 'Person',
      name: 'Igor Ganapolsky',
      url: 'https://github.com/IgorGanapolsky',
      sameAs: [
        'https://github.com/IgorGanapolsky',
        'https://www.linkedin.com/in/igorganapolsky',
      ],
    },
  };

  const datasetLd = {
    '@context': 'https://schema.org',
    '@type': 'Dataset',
    name: 'ThumbGate Operational Snapshot',
    description:
      'First-party operational snapshot from the ThumbGate pre-action check runtime: configured checks, and Bayes error rate when the sample supports it.',
    url: 'https://thumbgate.ai/numbers',
    license: 'https://opensource.org/licenses/MIT',
    creator: softwareLd.creator,
    dateModified: nowDate,
    datePublished: nowDate,
    keywords: [
      'AI agent gates',
      'prevention rules',
      'Bayes error rate',
      'self-improving agents',
    ],
    variableMeasured: [
      { '@type': 'PropertyValue', name: 'configured_gates', value: gate.totalGates },
      {
        '@type': 'PropertyValue',
        name: 'bayes_error_rate',
        value: gate.bayesErrorRate,
      },
    ],
  };

  const bayesLine = gate.bayesErrorRate === null || gate.bayesErrorRate === undefined
    ? 'n/a'
    : `${(gate.bayesErrorRate * 100).toFixed(1)}%`;
  const bayesSub = gate.bayesErrorRate === null || gate.bayesErrorRate === undefined
    ? 'needs both safe and harmful feedback sequences'
    : 'irreducible error given current feature set';

  const lastPromotionLine = (() => {
    if (!gate.lastPromotion) return 'none';
    const id = gate.lastPromotion.gateId || 'unknown';
    const ts = gate.lastPromotion.timestamp
      ? new Date(gate.lastPromotion.timestamp).toISOString().slice(0, 10)
      : null;
    return ts ? `${escapeHtml(id)} on ${ts}` : escapeHtml(id);
  })();

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="generator" content="ThumbGate">
<meta name="author" content="Igor Ganapolsky">
<title>ThumbGate — The Numbers | First-Party Data Snapshot</title>
<meta name="robots" content="noindex, nofollow">
<meta name="description" content="ThumbGate's generated first-party operational snapshot: configured pre-action checks, and scorer calibration when the sample supports it.">
<meta property="og:title" content="ThumbGate — The Numbers">
<meta property="og:description" content="Generated first-party operational snapshot: configured gates and explicit zero-evidence caveats.">
<meta property="og:type" content="website">
<meta property="og:url" content="https://thumbgate.ai/numbers">
<meta name="twitter:card" content="summary_large_image">
<link rel="canonical" href="https://thumbgate.ai/numbers">
<link rel="icon" type="image/png" href="/thumbgate-icon.png">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<script defer data-domain="thumbgate.ai" src="https://plausible.io/js/script.js"></script>

<script type="application/ld+json">
${JSON.stringify(softwareLd, null, 2)}
</script>

<script type="application/ld+json">
${JSON.stringify(datasetLd, null, 2)}
</script>

<style>
  *, *::before, *::after { margin: 0; padding: 0; box-sizing: border-box; }
  :root {
    --bg: #0a0a0b;
    --bg-card: #161618;
    --bg-raised: #111113;
    --border: #222225;
    --text: #e8e8ec;
    --muted: #8b8b94;
    --cyan: #22d3ee;
    --green: #34d399;
    --amber: #fbbf24;
    --amber-soft: rgba(251, 191, 36, 0.1);
    --amber-line: rgba(251, 191, 36, 0.34);
  }
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: var(--bg); color: var(--text); line-height: 1.6; }
  nav { padding: 1rem 2rem; border-bottom: 1px solid var(--border); display: flex; gap: 1.5rem; align-items: center; }
  nav a { color: var(--muted); text-decoration: none; font-size: 0.9rem; }
  nav a:hover { color: var(--cyan); }
  nav .brand { color: var(--text); font-weight: 700; font-size: 1.05rem; text-decoration: none; }
  .container { max-width: 900px; margin: 0 auto; padding: 3rem 1.5rem 5rem; }
  h1 { font-size: 2.4rem; line-height: 1.15; margin-bottom: 0.75rem; }
  h2 { font-size: 1.35rem; color: var(--cyan); margin: 3rem 0 1rem; }
  .subtitle { color: var(--muted); font-size: 1.05rem; max-width: 640px; margin-bottom: 1.25rem; }
  .freshness {
    display: inline-block;
    padding: 6px 14px;
    background: rgba(52, 211, 153, 0.08);
    border: 1px solid rgba(52, 211, 153, 0.35);
    border-radius: 999px;
    color: var(--green);
    font-size: 0.82rem;
    font-weight: 600;
    margin-bottom: 2.5rem;
  }
  .truth-note {
    background: var(--amber-soft);
    border: 1px solid var(--amber-line);
    border-radius: 12px;
    color: #fde68a;
    padding: 16px 18px;
    margin: 0 0 2.5rem;
    font-size: 0.95rem;
  }
  .truth-note strong { color: #fff3bd; }
  .stats-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 18px; margin: 1.5rem 0; }
  .stat-card {
    background: var(--bg-card);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 22px 20px;
  }
  .stat-label { color: var(--muted); font-size: 0.82rem; text-transform: uppercase; letter-spacing: 0.04em; margin-bottom: 10px; }
  .stat-value { font-size: 2.1rem; font-weight: 700; color: var(--text); line-height: 1.1; }
  .stat-sub { color: var(--muted); font-size: 0.85rem; margin-top: 8px; }
  .stat-source { display: block; color: var(--cyan); font-size: 0.75rem; text-decoration: none; margin-top: 10px; }
  .stat-source:hover { text-decoration: underline; }
  .method {
    background: var(--bg-raised);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 22px 24px;
    color: var(--muted);
    font-size: 0.95rem;
  }
  .method strong { color: var(--text); }
  .method ul { margin: 10px 0 0 18px; }
  .method li { margin-bottom: 6px; }
  .cta { text-align: center; margin-top: 3rem; }
  .cta a {
    display: inline-block;
    padding: 14px 28px;
    background: var(--cyan);
    color: #0a0a0b;
    border-radius: 10px;
    font-weight: 700;
    text-decoration: none;
  }
  .footer-note { color: var(--muted); font-size: 0.85rem; margin-top: 1.5rem; text-align: center; }
  .footer-note a { color: var(--cyan); text-decoration: none; }
</style>
</head>
<body>
<nav>
  <a class="brand" href="/">ThumbGate</a>
  <a href="/learn">Learn</a>
  <a href="/compare">Compare</a>
  <a href="/dashboard">Dashboard</a>
</nav>

<main class="container">
  <h1>The Numbers</h1>
  <p class="subtitle">Generated first-party operational snapshot from the ThumbGate runtime. This is not customer traction, install volume, revenue, or proof that a configured gate has fired.</p>
  <div class="freshness">Updated: ${escapeHtml(nowDate)} · Version ${escapeHtml(version)}</div>
  <div class="truth-note"><strong>Read this first:</strong> configured checks are inventory, not proof that a check fired. This page no longer reports block, warning or time-saved totals, because the counters behind them mix calls that only got a warning with real blocks.</div>

  <h2>Gate enforcement</h2>
  <div class="stats-grid">
    <div class="stat-card">
      <div class="stat-label">Configured checks</div>
      <div class="stat-value">${formatNumber(gate.totalGates)}</div>
      <div class="stat-sub">${formatNumber(gate.manualGates)} shipped defaults · ${formatNumber(gate.autoPromotedGates)} auto-promoted; inventory, not usage</div>
      <a class="stat-source" href="https://github.com/IgorGanapolsky/ThumbGate/blob/main/scripts/gate-stats.js">source: gate-stats.js</a>
    </div>
    <div class="stat-card">
      <div class="stat-label">Scorer Bayes error</div>
      <div class="stat-value">${escapeHtml(bayesLine)}</div>
      <div class="stat-sub">${bayesSub}</div>
      <a class="stat-source" href="https://github.com/IgorGanapolsky/ThumbGate/blob/main/scripts/bayes-optimal-gate.js">source: bayes-optimal-gate.js</a>
    </div>
  </div>

  <h2>Methodology</h2>
  <div class="method">
    <p><strong>Where the numbers come from.</strong> This page is regenerated from local scripts — no survey data, no hand-edited figures, no third-party attribution. Every number on this page is produced by code in the public <a href="https://github.com/IgorGanapolsky/ThumbGate">ThumbGate repo</a>.</p>
    <ul>
      <li><strong>Configured checks</strong> — union of shipped default rules and the auto-promotion ledger. This is inventory, not proof that the check fired.</li>
      <li><strong>Bayes error rate</strong> — shown only when the feedback sample contains both safe and harmful outcomes. One-class samples are reported as n/a.</li>
    </ul>
    <p style="margin-top:12px;">Last auto-promotion: ${lastPromotionLine}. Regenerated on every release via <code>npm run numbers:generate</code> and on a weekly cadence.</p>
  </div>

  <div class="cta">
    <a href="https://thumbgate.ai/install">Install ThumbGate</a>
    <div class="footer-note">Prefer the raw feed? See <a href="https://github.com/IgorGanapolsky/ThumbGate">GitHub</a> or run <code>npm run gate:stats</code> locally.</div>
    <div class="footer-note">Generated at ${escapeHtml(nowIso)} UTC.</div>
  </div>
</main>
</body>
</html>
`;
}

function generate(options = {}) {
  const now = options.now instanceof Date ? options.now : new Date();
  const nowIso = now.toISOString();
  const nowDate = nowIso.slice(0, 10);
  const version = options.version || loadVersion();
  const { gate } = options.data || collectStats();

  const html = renderNumbersPage({ version, nowIso, nowDate, gate });
  const outPath = options.outPath || OUTPUT_PATH;
  fs.writeFileSync(outPath, html);
  return { outPath, bytes: Buffer.byteLength(html), version, nowDate };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  try {
    const result = generate();
    console.log(`wrote ${result.outPath} (${result.bytes} bytes) · version ${result.version} · dated ${result.nowDate}`);
  } catch (err) {
    console.error('generate-numbers-page failed:', err.message);
    process.exit(1);
  }
}

module.exports = {
  generate,
  renderNumbersPage,
  OUTPUT_PATH,
};
