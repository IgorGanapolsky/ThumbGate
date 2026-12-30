#!/usr/bin/env node
'use strict';

// Report-only: lists checkout clicks older than 24h with no matching paid order.
// A checkout click is not a sale. Reads the local telemetry and revenue ledgers,
// writes nothing, and sends nothing.
//
//   node scripts/checkout-follow-up.js [--dir <feedbackDir>] [--hours 24] [--json]

const fs = require('fs');
const path = require('path');
const { isCheckoutStartEvent } = require('./telemetry-analytics');

const DEFAULT_HOURS = 24;
const KEY_FIELDS = ['installId', 'traceId', 'acquisitionId', 'sessionId', 'visitorId', 'customerId'];

function readJsonl(filePath) {
  if (!fs.existsSync(filePath)) return [];
  const rows = [];
  for (const line of fs.readFileSync(filePath, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch (_) { /* skip a torn line */ }
  }
  return rows;
}

function keysOf(row) {
  const keys = [];
  for (const field of KEY_FIELDS) {
    const value = row && row[field];
    if (value) keys.push(`${field}:${String(value)}`);
  }
  return keys;
}

function timeOf(row) {
  for (const raw of [row.receivedAt, row.timestamp, row.createdAt]) {
    const ms = typeof raw === 'number' ? raw : Date.parse(raw);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

/**
 * @param {object[]} telemetry telemetry-pings rows
 * @param {object[]} revenue revenue-events rows
 * @param {{now?: number, hours?: number}} options
 */
function buildReport(telemetry, revenue, options = {}) {
  const now = options.now === undefined ? Date.now() : options.now;
  const hours = Number.isFinite(options.hours) && options.hours > 0 ? options.hours : DEFAULT_HOURS;
  const cutoff = now - hours * 3600 * 1000;

  const paidByKey = new Map();
  for (const row of revenue) {
    if (String(row.status || 'paid').toLowerCase() !== 'paid') continue;
    // A trial's later payment says nothing about clicks made during the trial; its $0 row covers the first.
    if (row.metadata?.convertedTrial) continue;
    const paidAt = timeOf(row);
    for (const key of keysOf(row)) {
      // Keep the LATEST paid time per key so a repeat buyer's later order still matches a later click.
      // An undated paid order counts as paid at any time (safer for a follow-up list).
      const latest = paidByKey.get(key);
      const value = paidAt === null ? Infinity : paidAt;
      if (latest === undefined || value > latest) paidByKey.set(key, value);
    }
  }

  const clicks = telemetry
    .filter((row) => isCheckoutStartEvent(row.eventType || row.event))
    // Skip rows the telemetry audience classifier marked as internal, test or bot traffic.
    .filter((row) => row.isExternal !== false && row.isBotTraffic !== true)
    .map((row) => ({ row, at: timeOf(row) }))
    .filter((entry) => entry.at !== null);

  const items = [];
  let paid = 0;
  let tooRecent = 0;
  for (const { row, at } of clicks) {
    const matchedPaid = keysOf(row).some((key) => {
      const paidAt = paidByKey.get(key);
      return paidAt !== undefined && paidAt >= at - 1000;
    });
    if (matchedPaid) { paid += 1; continue; }
    if (at > cutoff) { tooRecent += 1; continue; }
    items.push({
      clickedAt: new Date(at).toISOString(),
      hoursSinceClick: Math.floor((now - at) / 3600000),
      eventType: row.eventType || row.event,
      source: String(row.source || row.utmSource || '').replace(/\|/g, '/') || null,
      key: String(keysOf(row)[0] || '').replace(/\|/g, '/') || null,
    });
  }
  items.sort((a, b) => a.clickedAt.localeCompare(b.clickedAt));

  return {
    generatedAt: new Date(now).toISOString(),
    thresholdHours: hours,
    checkoutClicks: clicks.length,
    paid,
    tooRecentToJudge: tooRecent,
    needFollowUp: items.length,
    items,
  };
}

function toMarkdown(report) {
  const lines = [
    `Checkout clicks: ${report.checkoutClicks}. Paid: ${report.paid}. Under ${report.thresholdHours}h old: ${report.tooRecentToJudge}. Need follow-up: ${report.needFollowUp}.`,
    '',
  ];
  if (!report.items.length) return `${lines.join('\n')}No unpaid checkout clicks older than ${report.thresholdHours}h.\n`;
  lines.push('| Clicked at (UTC) | Hours ago | Event | Source | Key |', '|---|---|---|---|---|');
  for (const item of report.items) {
    lines.push(`| ${item.clickedAt} | ${item.hoursSinceClick} | ${item.eventType} | ${item.source || '-'} | ${item.key || '-'} |`);
  }
  return `${lines.join('\n')}\n`;
}

function main(argv = process.argv.slice(2)) {
  const arg = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const dir = arg('--dir') || require('./feedback-paths').getFeedbackPaths().FEEDBACK_DIR;
  const hours = Number(arg('--hours'));
  const report = buildReport(
    readJsonl(path.join(dir, 'telemetry-pings.jsonl')),
    readJsonl(path.join(dir, 'revenue-events.jsonl')),
    { hours },
  );
  process.stdout.write(argv.includes('--json') ? `${JSON.stringify(report, null, 2)}\n` : toMarkdown(report));
  return report;
}

if (require.main === module) main();

module.exports = { buildReport, toMarkdown, readJsonl, keysOf, timeOf, main };
