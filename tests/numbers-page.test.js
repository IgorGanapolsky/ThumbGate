'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const pkg = require('../package.json');

const {
  generate,
  renderNumbersPage,
} = require('../scripts/generate-numbers-page');

const FIXTURE_STATS = {
  totalGates: 42,
  manualGates: 12,
  autoPromotedGates: 30,
  blockGates: 25,
  warnGates: 17,
  totalBlocked: 180,
  totalWarned: 40,
  topBlocked: { id: 'never-force-push-main', occurrences: 23 },
  lastPromotion: {
    gateId: 'never-force-push-main',
    timestamp: '2026-04-18T12:00:00Z',
  },
  estimatedHoursSaved: '55.0',
  bayesErrorRate: 0.031,
  gates: [],
};

describe('generate-numbers-page renderer', () => {
  const html = renderNumbersPage({
    version: '1.12.2',
    nowIso: '2026-04-20T10:00:00.000Z',
    nowDate: '2026-04-20',
    gate: FIXTURE_STATS,
  });

  it('emits a visible freshness marker with the generation date', () => {
    assert.ok(
      html.includes('Updated: 2026-04-20'),
      'expected visible "Updated: 2026-04-20" marker in the rendered HTML',
    );
  });

  it('emits a SoftwareApplication JSON-LD block with dateModified', () => {
    assert.ok(
      html.includes('"@type": "SoftwareApplication"'),
      'expected SoftwareApplication JSON-LD type',
    );
    assert.ok(
      html.includes('"dateModified": "2026-04-20"'),
      'expected JSON-LD dateModified equal to nowDate',
    );
  });

  it('emits a Dataset JSON-LD with variableMeasured entries for the headline numbers', () => {
    assert.ok(
      html.includes('"@type": "Dataset"'),
      'expected Dataset JSON-LD type',
    );
    assert.ok(
      html.includes('"name": "configured_gates"'),
      'expected configured_gates property in Dataset',
    );
    for (const name of ['actions_blocked', 'actions_warned', 'estimated_hours_saved', 'estimated_dollars_saved', 'tokens_saved_total']) {
      assert.ok(!html.includes(name), `${name} is not proven by the counters and must not be published`);
    }
  });

  it('emits stable authorship Person schema with sameAs links', () => {
    assert.ok(
      html.includes('"@type": "Person"'),
      'expected Person schema',
    );
    assert.ok(
      html.includes('"name": "Igor Ganapolsky"'),
      'expected author name',
    );
    assert.ok(
      html.includes('"sameAs"'),
      'expected sameAs array for authorship',
    );
    // Anchor the profile URL inside a quoted JSON-LD value to avoid CodeQL
    // "incomplete URL substring sanitization" (js/incomplete-url-substring-sanitization).
    assert.match(
      html,
      /"https:\/\/github\.com\/IgorGanapolsky"/,
      'expected GitHub profile as a quoted JSON-LD value in sameAs',
    );
  });

  it('renders inventory and scorer error, and no block, warning or savings totals', () => {
    assert.match(html, /<div class="stat-value">42<\/div>/);
    assert.ok(html.includes('3.1%'), 'expected bayes error rate display');
    assert.match(html, /configured checks are inventory/i);
    assert.doesNotMatch(html, /hard.block|actions blocked|actions warned|top recorded blocker|hours saved|dollars saved|tokens not spent/i);
    assert.doesNotMatch(html, /\$1\.23|468K|never-force-push-main \(|>180</);
  });

  it('says n/a when the scorer has no sample', () => {
    const zero = renderNumbersPage({
      version: '1.12.2',
      nowIso: '2026-04-20T10:00:00.000Z',
      nowDate: '2026-04-20',
      gate: { ...FIXTURE_STATS, bayesErrorRate: null },
    });
    assert.match(zero, /n\/a/);
  });

  it('links each stat back to its source script so numbers are auditable', () => {
    assert.ok(
      html.includes('scripts/gate-stats.js'),
      'expected source link to gate-stats.js',
    );
    assert.ok(
      html.includes('scripts/bayes-optimal-gate.js'),
      'expected source link to bayes-optimal-gate.js',
    );
  });

  it('escapes untrusted stat identifiers to prevent HTML injection', () => {
    const dangerous = renderNumbersPage({
      version: '1.0.0',
      nowIso: '2026-04-20T00:00:00.000Z',
      nowDate: '2026-04-20',
      gate: {
        ...FIXTURE_STATS,
        lastPromotion: { gateId: '<script>alert(1)</script>' },
      },
    });
    assert.ok(
      !dangerous.includes('<script>alert(1)</script>'),
      'raw <script> tag from topBlocked.id must be escaped',
    );
    assert.ok(
      dangerous.includes('&lt;script&gt;alert(1)&lt;/script&gt;'),
      'escaped script tag should appear in output',
    );
  });
});

describe('generate-numbers-page writer', () => {
  it('writes a file with SoftwareApplication JSON-LD when invoked with injected data', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-numbers-'));
    const outPath = path.join(tmpDir, 'numbers.html');
    try {
      const result = generate({
        version: '9.9.9',
        now: new Date('2026-04-20T00:00:00Z'),
        data: { gate: FIXTURE_STATS },
        outPath,
      });
      assert.equal(result.outPath, outPath);
      assert.ok(result.bytes > 1000, 'expected a non-trivial HTML file');
      const contents = fs.readFileSync(outPath, 'utf8');
      assert.ok(contents.startsWith('<!DOCTYPE html>'));
      assert.ok(contents.includes('"softwareVersion": "9.9.9"'));
      assert.ok(contents.includes('Updated: 2026-04-20'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('public/numbers.html generated artifact', () => {
  const numbersPath = path.resolve(__dirname, '..', 'public', 'numbers.html');

  it('exists in the public directory (regenerate via npm run numbers:generate)', () => {
    assert.ok(
      fs.existsSync(numbersPath),
      'public/numbers.html is missing — run `npm run numbers:generate`',
    );
  });

  it('contains a visible "Updated:" marker and dateModified JSON-LD', () => {
    const contents = fs.readFileSync(numbersPath, 'utf8');
    assert.match(
      contents,
      /Updated:\s*<time datetime="\d{4}-\d{2}-\d{2}"|Updated:\s*\d{4}-\d{2}-\d{2}/,
      'expected a visible "Updated:" marker',
    );
    assert.match(
      contents,
      /"dateModified":\s*"\d{4}-\d{2}-\d{2}"/,
      'expected JSON-LD dateModified ISO date',
    );
  });

  it('publishes no block, warning, hour or savings totals', () => {
    const contents = fs.readFileSync(numbersPath, 'utf8');
    assert.doesNotMatch(contents, /hard.block|actions blocked|actions warned|actions_blocked|hours saved|dollars saved|tokens not spent|8,602|2151|22\.4M/i);
  });

  it('keeps the made-up cost example marked beside its numbers', () => {
    const page = fs.readFileSync(path.resolve(__dirname, '..', 'public', 'agents-cost-savings.html'), 'utf8');
    assert.match(page, /Tool calls blocked : 247 \(illustrative\)/);
  });

  it('stays synced to the current package version and snapshot wording', () => {
    const contents = fs.readFileSync(numbersPath, 'utf8');

    assert.match(
      contents,
      new RegExp(`"softwareVersion": "${pkg.version.replaceAll('.', '\\.')}"`),
      'expected public/numbers.html to match package.json version',
    );
    assert.match(contents, /First-Party Data Snapshot/);
    assert.doesNotMatch(contents, /Live First-Party Data/);
  });
});

describe('freshness markers on public pages', () => {
  const ROOT = path.resolve(__dirname, '..');
  const PAGES = [
    'public/learn.html',
    'public/lessons.html',
    'public/codex-plugin.html',
    'public/pro.html',
    'public/dashboard.html',
  ];

  for (const rel of PAGES) {
    it(`${rel} has a visible freshness marker and JSON-LD dateModified`, () => {
      const full = path.join(ROOT, rel);
      const contents = fs.readFileSync(full, 'utf8');
      assert.match(
        contents,
        rel === 'public/dashboard.html'
          ? /Data refreshed:\s*<time id="dashboardRefreshedAt">Waiting for data<\/time>/
          : /Updated:\s*<time datetime="\d{4}-\d{2}-\d{2}"/,
        `${rel} must include a visible freshness marker`,
      );
      assert.match(
        contents,
        /"dateModified":\s*"\d{4}-\d{2}-\d{2}"/,
        `${rel} must include JSON-LD dateModified`,
      );
      assert.ok(
        contents.includes('"name": "Igor Ganapolsky"'),
        `${rel} must stamp consistent authorship (Igor Ganapolsky)`,
      );
    });
  }
});
