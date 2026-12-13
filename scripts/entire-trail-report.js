#!/usr/bin/env node
'use strict';

const { spawnSync } = require('node:child_process');

const UNAVAILABLE_MESSAGE = 'entire CLI not available - skipping trail report';
const SHA_KEYS = new Set(['sha', 'commitsha', 'commit', 'oid', 'gitsha', 'checkpointsha']);
const FINDING_ARRAY_KEYS = new Set(['findings', 'trailfindings', 'trailfinding']);
const CHECKPOINT_ARRAY_KEYS = new Set(['checkpoints', 'trailcheckpoints']);

function normalizedKey(key) {
  return String(key).toLowerCase().replace(/[^a-z0-9]/g, '');
}

function walk(value, visit, parentKey = '') {
  if (!value || typeof value !== 'object') return;
  visit(value, parentKey);
  if (Array.isArray(value)) {
    for (const item of value) walk(item, visit, parentKey);
    return;
  }
  for (const [key, child] of Object.entries(value)) walk(child, visit, key);
}

function findValue(root, keys) {
  let found;
  walk(root, (value, parentKey) => {
    if (found !== undefined || Array.isArray(value)) return;
    for (const [key, child] of Object.entries(value)) {
      if (keys.has(normalizedKey(key)) && child !== null && child !== undefined && typeof child !== 'object') {
        found = child;
        return;
      }
    }
    if (keys.has(normalizedKey(parentKey)) && typeof value !== 'object') found = value;
  });
  return found;
}

function findArrays(root, keys) {
  const arrays = [];
  walk(root, (value, parentKey) => {
    if (Array.isArray(value) && keys.has(normalizedKey(parentKey))) arrays.push(value);
  });
  return arrays;
}

function isBlockingFinding(finding) {
  if (!finding || typeof finding !== 'object') return false;
  const explicit = ['blocking', 'isBlocking', 'blocksMerge', 'blocks_merge', 'is_blocking'];
  for (const key of explicit) {
    if (finding[key] === true || String(finding[key]).toLowerCase() === 'true') return true;
  }
  const labels = ['severity', 'status', 'level', 'kind', 'type', 'priority'];
  return labels.some((key) => /^(blocking|blocker)$/.test(String(finding[key] || '').toLowerCase()));
}

function countStructuredFindings(data) {
  const arrays = findArrays(data, FINDING_ARRAY_KEYS);
  if (!arrays.length) return undefined;
  const findings = arrays[0];
  return {
    findingCount: findings.length,
    blockingFindingCount: findings.filter(isBlockingFinding).length,
  };
}

function parseFindingSummary(text, structured) {
  const output = String(text || '');
  const blockingMatch = output.match(/\b(\d+)\s+blocking\s+findings?\b/i)
    || output.match(/\bblocking(?:\s+findings?)?\s*[:=]\s*(\d+)\b/i);
  const totalMatch = output.match(/\b(?:total\s+)?findings?\s*[:=]\s*(\d+)\b/i)
    || output.match(/\b(\d+)\s+(?:total\s+)?findings?\b/i);
  let findingCount = totalMatch ? Number(totalMatch[1]) : undefined;
  let blockingFindingCount = blockingMatch ? Number(blockingMatch[1]) : undefined;

  if (findingCount === undefined && /\bno findings\b|\b0 findings\b/i.test(output)) findingCount = 0;
  if (findingCount === undefined && structured) findingCount = structured.findingCount;
  if (blockingFindingCount === undefined && structured) blockingFindingCount = structured.blockingFindingCount;

  if (findingCount === undefined) {
    const findingLines = output.split(/\r?\n/).filter((line) =>
      /^\s*(?:[-*]\s+|\d+[.)]\s+|finding\b|\[(?:blocking|blocker|warning|info)\])/i.test(line),
    );
    findingCount = findingLines.length;
    if (blockingFindingCount === undefined) {
      blockingFindingCount = findingLines.filter((line) => /\b(blocking|blocker)\b/i.test(line)).length;
    }
  }

  return {
    findingCount: findingCount || 0,
    blockingFindingCount: blockingFindingCount || 0,
  };
}

function checkpointSha(checkpoint) {
  if (typeof checkpoint === 'string') return checkpoint;
  return findValue(checkpoint, SHA_KEYS);
}

function buildTrailReport(showData, findingText) {
  const trail = showData && showData.trail && typeof showData.trail === 'object' ? showData.trail : showData;
  const structured = countStructuredFindings(showData);
  const counts = parseFindingSummary(findingText, structured);
  const checkpoints = findArrays(showData, CHECKPOINT_ARRAY_KEYS)[0] || [];
  const lastCheckpoint = checkpoints.length ? checkpoints[checkpoints.length - 1] : undefined;
  const report = {
    branch: findValue(trail, new Set(['branch', 'branchname', 'gitbranch']))
      || process.env.GITHUB_HEAD_REF || process.env.GITHUB_REF_NAME || 'unknown',
    trailId: findValue(trail, new Set(['trailid', 'trail_id'])) || (trail && trail.id),
    ...counts,
    checkpointCount: checkpoints.length,
    lastCheckpointSha: lastCheckpoint === undefined ? undefined : checkpointSha(lastCheckpoint),
  };
  if (!report.trailId) delete report.trailId;
  if (!report.lastCheckpointSha) delete report.lastCheckpointSha;
  return report;
}

function formatText(report) {
  const lines = [`Branch: ${report.branch}`];
  if (report.trailId) lines.push(`Trail ID: ${report.trailId}`);
  lines.push(
    `Findings: ${report.findingCount}`,
    `Blocking findings: ${report.blockingFindingCount}`,
    `Checkpoints: ${report.checkpointCount}`,
  );
  if (report.lastCheckpointSha) lines.push(`Last checkpoint SHA: ${report.lastCheckpointSha}`);
  return lines.join('\n');
}

function run() {
  const binary = process.env.ENTIRE_BIN || 'entire';
  const show = spawnSync(binary, ['trail', 'show', '--json'], { encoding: 'utf8' });
  if (show.error || show.status !== 0) {
    process.stdout.write(`${UNAVAILABLE_MESSAGE}\n`);
    return 0;
  }

  const findings = spawnSync(binary, ['trail', 'finding'], { encoding: 'utf8' });
  if (findings.error || findings.status !== 0) {
    process.stdout.write(`${UNAVAILABLE_MESSAGE}\n`);
    return 0;
  }

  try {
    const showData = JSON.parse(show.stdout || '{}');
    const report = buildTrailReport(showData, findings.stdout || '');
    const output = process.argv.includes('--json') ? JSON.stringify(report, null, 2) : formatText(report);
    process.stdout.write(`${output}\n`);
    return 0;
  } catch (_) {
    process.stdout.write(`${UNAVAILABLE_MESSAGE}\n`);
    return 0;
  }
}

if (require.main === module) process.exitCode = run();

module.exports = { buildTrailReport, formatText, parseFindingSummary };
