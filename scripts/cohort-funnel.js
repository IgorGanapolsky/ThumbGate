#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { keysOf, readJsonl, timeOf } = require('./checkout-follow-up');
const { isCheckoutStartEvent, TELEMETRY_FILE_NAME } = require('./telemetry-analytics');
const { getFeedbackPaths } = require('./feedback-paths');

const REVENUE_FILE_NAME = 'revenue-events.jsonl';
const STAGES = [
  { id: 'install', label: 'Install', cliOptIn: true, note: 'Observed CLI init pings represent installs. npm downloads are outside this cohort.' },
  { id: 'firstVerifiedBlock', label: 'First verified block', cliOptIn: true, note: 'Observed real block pings can be missing even when an install is known.' },
  { id: 'checkoutStart', label: 'Checkout start', cliOptIn: false, note: 'Web telemetry is separate. A start needs a shared identity and an observed install and block.' },
  { id: 'paid', label: 'Paid', cliOptIn: false, note: 'Paid revenue ledger entries need a shared identity and all earlier stages.' },
];
const COVERAGE_NOTE = 'CLI telemetry is opt-in. Drops count installs without the next observed, linked event as of the supplied logs.';
const BLOCK_EVENTS = new Set(['first_block', 'first_blocked_tool_call']);
const NON_CUSTOMER_VISITORS = new Set(['bot', 'ci', 'owner']);

function telemetryStage(row) {
  if (!row || row.isExternal === false || row.isBotTraffic === true || row.isInternal === true
    || row.isTest === true || row.demo === true || row.demo === 'true'
    || NON_CUSTOMER_VISITORS.has(String(row.visitorType).toLowerCase())) return -1;

  const type = String(row.eventType || row.event || '').toLowerCase();
  if (type === 'cli_init') return 0;
  if (BLOCK_EVENTS.has(type)) return 1;
  return isCheckoutStartEvent(type) ? 2 : -1;
}

function timedEvent(row, stage) {
  if (stage < 0) return [];
  const at = timeOf(row);
  if (at === null || Math.abs(at) > 8.64e15) return [];

  const keys = keysOf(row).filter((key) => !/^[^:]+:\s*(?:unknown|undefined|null)?\s*$/i.test(key));
  const installKey = keys.find((key) => key.startsWith('installId:'));
  return keys.length ? [{ at, stage, keys, installKey }] : [];
}

function matchInstall(event, installs, installsByKey) {
  if (event.installKey) return installs.get(event.installKey);

  const matches = new Set();
  for (const key of event.keys) {
    for (const install of installsByKey.get(key) || []) matches.add(install);
    if (matches.size > 1) return undefined;
  }
  return matches.values().next().value;
}

function buildReport(telemetry, revenue) {
  const events = [
    ...telemetry.flatMap((row) => timedEvent(row, telemetryStage(row))),
    // A $0 row is a free trial, not a payment.
    ...revenue.flatMap((row) => timedEvent(row, String(row?.status).toLowerCase() === 'paid' && !(row.amountKnown && row.amountCents === 0) ? 3 : -1)),
  ].sort((a, b) => a.at - b.at || a.stage - b.stage);

  const installs = new Map();
  const installsByKey = new Map();
  const countsByDate = new Map();
  for (const event of events) {
    if (event.stage === 0 && !event.installKey) continue;
    if (event.stage === 0 && !installs.has(event.installKey)) {
      const date = new Date(event.at).toISOString().split('T')[0];
      if (!countsByDate.has(date)) countsByDate.set(date, STAGES.map(() => 0));
      installs.set(event.installKey, { counts: countsByDate.get(date), stage: -1 });
    }

    const install = matchInstall(event, installs, installsByKey);
    if (!install || event.stage > install.stage + 1) continue;
    if (event.stage === install.stage + 1) {
      install.counts[event.stage] += 1;
      install.stage = event.stage;
    }

    // Observed stages can introduce new keys for later events, such as a browser session at checkout.
    for (const key of event.keys) {
      if (!installsByKey.has(key)) installsByKey.set(key, new Set());
      installsByKey.get(key).add(install);
    }
  }

  const cohorts = [...countsByDate].map(([date, counts]) => ({
    date,
    stages: Object.fromEntries(STAGES.map(({ id }, index) => [id, counts[index]])),
    drops: STAGES.slice(1).map(({ id }, index) => {
      const count = counts[index] - counts[index + 1];
      return { from: STAGES[index].id, to: id, count, rate: counts[index] ? count / counts[index] : null };
    }),
  }));
  return { cohortBasis: 'First observed CLI init date (UTC), one row per cohort', coverageNote: COVERAGE_NOTE, stages: STAGES, cohorts };
}

function toMarkdown(report) {
  const labels = report.stages.map(({ label }) => label);
  const header = ['Install date (UTC)', ...labels, ...labels.slice(1).map((label, i) => `${labels[i]} → ${label} drop`)];
  const row = (cells) => `| ${cells.join(' | ')} |`;
  const lines = ['# Install cohort funnel', '', report.coverageNote, ''];
  for (const stage of report.stages) {
    lines.push(`- **${stage.label}** (${stage.cliOptIn ? 'CLI opt-in' : 'independent of CLI consent'}). ${stage.note}`);
  }
  lines.push('');
  for (const [file, present] of Object.entries(report.inputs || {})) {
    if (!present) lines.push(`Missing local ledger: \`${file}\`.`, '');
  }
  if (!report.cohorts.length) lines.push('No install cohorts observed.');
  else {
    lines.push(row(header), row(header.map(() => '---')));
    for (const cohort of report.cohorts) {
      const drops = cohort.drops.map(({ count, rate }) => rate === null ? '—' : `${count} (${(rate * 100).toFixed(1)}%)`);
      lines.push(row([cohort.date, ...report.stages.map(({ id }) => cohort.stages[id]), ...drops]));
    }
  }
  return `${lines.join('\n')}\n`;
}

function main(argv = process.argv.slice(2)) {
  const { values } = parseArgs({ args: argv, options: {
    dir: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean' },
  } });
  if (values.help) {
    process.stdout.write('Usage: node scripts/cohort-funnel.js [--dir <feedbackDir>] [--json]\n');
    return;
  }

  const { FEEDBACK_DIR } = getFeedbackPaths({ feedbackDir: values.dir });
  const inputNames = [TELEMETRY_FILE_NAME, REVENUE_FILE_NAME];
  const inputPaths = inputNames.map((name) => path.join(FEEDBACK_DIR, name));
  const report = buildReport(...inputPaths.map(readJsonl));
  report.inputs = Object.fromEntries(inputNames.map((name, i) => [name, fs.existsSync(inputPaths[i])]));
  process.stdout.write(values.json ? `${JSON.stringify(report, null, 2)}\n` : toMarkdown(report));
}

if (require.main === module) main();

module.exports = { buildReport, toMarkdown };
