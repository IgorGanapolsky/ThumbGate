#!/usr/bin/env node
'use strict';

/**
 * social-post-hourly.js → now "social-post-daily.js" in practice
 *
 * Generates ONE quality social-post draft per day. This legacy entry point is
 * preview-only: publishing must use direct platform paths with explicit approval.
 *
 * Rotate a developer example each day. A local count describes logged decisions
 * only. Suppress it when the window contains no denials or warnings.
 *
 * Manual/operator-run only. Do not add public scheduled social-post workflows;
 * keep outbound publishing behind explicit human approval and private ops state.
 *
 * Usage:
 *   node scripts/social-post-hourly.js --dry-run   # preview only
 */

require('dotenv').config();

const { generateWeeklyStatsPost } = require('./daily-digest');
const {
  blockZernioMutation,
  isZernioQuotaError,
} = require('./social-analytics/publishers/zernio');

// Platforms that support text-only posts.
// Reddit EXCLUDED — engagement only via reply-monitor, not auto-posting.
// Instagram EXCLUDED — requires media.
// TikTok EXCLUDED — requires video.
const TEXT_PLATFORMS = new Set(['linkedin', 'twitter']);

// 7 angles, one per day of the week (Monday=0 through Sunday=6)
// Ratio: 2 educational, 2 product, 2 hot-take/community, 1 tip
const DAILY_ANGLES = [
  'horror-story',    // Monday: shared branch scenario
  'educational',     // Tuesday: Teach a concept (context engineering, gate patterns)
  'product-demo',    // Wednesday: Specific feature highlight with concrete example
  'hot-take',        // Thursday: Contrarian opinion about AI coding agents
  'community',       // Friday: Highlight a user, contributor, or community discussion
  'tip',             // Saturday: Quick actionable tip
  'stats',           // Sunday: decisions in the last 24 hours
];

function getTodayAngle() {
  const day = new Date().getUTCDay(); // 0=Sun, 1=Mon, ..., 6=Sat
  // Remap: Mon=0, Tue=1, ..., Sun=6
  const idx = day === 0 ? 6 : day - 1;
  return DAILY_ANGLES[idx];
}

// Angles to rotate through when the primary 'stats' angle is suppressed
// because there's no activity to report. Ordered by deterministic safety:
// each entry is a purely evergreen angle with NO dynamic values that can
// be zero. See 2026-04-21 Bluesky incident where an unsuppressed stats
// post shipped "blocked 0 mistakes, saving ~0 hours" to the public feed.
const STATS_FALLBACK_CHAIN = ['educational', 'hot-take', 'tip'];

function pickStatsFallbackAngle() {
  // Keep the fallback deterministic within each UTC day.
  const idx = new Date().getUTCDay() % STATS_FALLBACK_CHAIN.length;
  return STATS_FALLBACK_CHAIN[idx];
}

// The direct platform adapter adds attribution to the first-party destination.
const SETUP_GUIDE = 'https://thumbgate.ai/install';
const HOSTS = 'https://thumbgate.ai/host-matrix';

function generatePost(angle, readStats = generateWeeklyStatsPost) {
  switch (angle) {
    case 'horror-story':
      return [
        'Could an agent overwrite your teammate’s fix?',
        'The default ThumbGate hook in Claude Code blocks a force push before Git runs.',
        `Check your agent’s support\n${HOSTS}`,
      ].join('\n\n');

    case 'educational':
      return [
        'Switching agents? Here’s how a force push is handled.',
        'Claude Code + ThumbGate hook → blocked by default\nMCP alone → advisory, the agent can proceed',
        `Find your agent\n${HOSTS}`,
      ].join('\n\n');

    case 'product-demo':
      return [
        'Testing a rule? Send one JSON proposal at a time to thumbgate gate-check. Git never runs.',
        'Default results\ngit status → allowed\nForce push → blocked',
        `Get the CLI\n${SETUP_GUIDE}`,
      ].join('\n\n');

    case 'hot-take':
      return [
        'Can an agent repeat a command you flagged?',
        'A warning lets it continue. One typed thumbs-down on a specific command can block a repeat.',
        `Check your agent’s support\n${HOSTS}`,
      ].join('\n\n');

    case 'community':
      return [
        'An agent edits generated HTML. The next build erases the fix.',
        'A precise rule should flag the generated file and let the template edit through.',
        'Which two file paths would you use to test that rule? A made-up example works.',
      ].join('\n\n');

    case 'tip':
      return [
        'New repo? Run thumbgate doctor.',
        '“Overall: READY” means no readiness warnings. MCP alone is advisory.',
        `Check your hook setup\n${SETUP_GUIDE}`,
      ].join('\n\n');

    case 'stats':
    default: {
      const { stats, suppressed } = readStats({ periodDays: 1 });
      const decisions = [];
      for (const [count, label] of [[stats?.blockedCount, 'denial'], [stats?.warnedCount, 'warning']]) {
        if (Number.isSafeInteger(count) && count > 0) {
          decisions.push(`${count} ${label}${count === 1 ? '' : 's'}`);
        }
      }
      if (suppressed || !decisions.length) return generatePost(pickStatsFallbackAngle());
      return [
        'Did the agent stop?',
        `Our local ThumbGate log recorded ${decisions.join(' and ')} in the last 24 hours. A warning lets it proceed.`,
        `Check your agent\n${HOSTS}`,
      ].join('\n\n');
    }
  }
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const angle = getTodayAngle();
  const content = generatePost(angle);

  console.log(`[daily-post] Day: ${new Date().toUTCString()}`);
  console.log(`[daily-post] Angle: ${angle}`);
  console.log(`[daily-post] Content:\n${content}\n`);

  if (dryRun) {
    console.log('[daily-post] Dry run — not posting.');
    return;
  }

  blockZernioMutation('daily_social_post');
}

function isNonFatalPostFailure(err) {
  return isZernioQuotaError(err);
}

function handlePostFailure(err) {
  if (isNonFatalPostFailure(err)) {
    console.warn(`[daily-post] Skipped: ${err.message}`);
    console.warn('[daily-post] Zernio monthly post quota reached; treating as a controlled skip.');
    return 0;
  }

  console.error('[daily-post] Fatal:', err.message);
  return 1;
}

function runCli({ run = main, exit = process.exit } = {}) {
  return run().catch(err => {
    const exitCode = handlePostFailure(err);
    if (exitCode !== 0) {
      exit(exitCode);
    }
  });
}

function isCliEntrypoint(entryModule = require.main) {
  return Boolean(entryModule && entryModule.filename === __filename);
}

if (isCliEntrypoint()) {
  void runCli();
}

module.exports = {
  DAILY_ANGLES,
  STATS_FALLBACK_CHAIN,
  TEXT_PLATFORMS,
  generatePost,
  getTodayAngle,
  handlePostFailure,
  isCliEntrypoint,
  isNonFatalPostFailure,
  main,
  pickStatsFallbackAngle,
  runCli,
};
