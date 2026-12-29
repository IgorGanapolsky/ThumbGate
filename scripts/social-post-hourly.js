#!/usr/bin/env node
'use strict';

/**
 * social-post-hourly.js → now "social-post-daily.js" in practice
 *
 * Generates ONE quality social-post draft per day. This legacy entry point is
 * preview-only: publishing must use direct platform paths with explicit approval.
 *
 * Strategy based on research of top SaaS companies (Linear, Vercel, Supabase,
 * PostHog, Cursor, Raycast, Cal.com):
 * - 1 post/day, not 24. Quality over volume.
 * - Rotate 7 content angles across the week (not 4 recycled hourly).
 * - Content ratio: 30% educational, 25% product demo, 25% community, 20% hot takes.
 * - NO Reddit auto-posting (ban risk). Reddit engagement via reply-monitor only.
 * - NO Dev.to auto-posting (counterproductive at high volume).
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
  'hypothetical',    // Monday: a what-if, labelled as one. Never report an incident that did not happen.
  'educational',     // Tuesday: Teach a concept (context engineering, gate patterns)
  'product-demo',    // Wednesday: Specific feature highlight with concrete example
  'hot-take',        // Thursday: Contrarian opinion about AI coding agents
  'community',       // Friday: Ask the community a question. Never invent a user or a finding.
  'tip',             // Saturday: Quick actionable tip
  'stats',           // Sunday: Weekly build-in-public numbers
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
  // UTCDay-driven rotation so different weeks don't repeat the same fallback.
  const idx = new Date().getUTCDay() % STATS_FALLBACK_CHAIN.length;
  return STATS_FALLBACK_CHAIN[idx];
}

function generatePost(angle) {
  const { post, stats, suppressed } = generateWeeklyStatsPost({ periodDays: 1 });
  // Primary CTA routes through the production landing page so the funnel
  // ledger (scripts/funnel/*) can attribute views → installs → paid. Links
  // should be attributed by the approved direct-platform publisher because
  // thumbgate.ai is in TRACKABLE_DOMAINS.
  // Earlier versions pointed at GitHub, which is un-tracked by our funnel and
  // invisible in revenue attribution — see 2026-04-21 distribution audit.
  const LANDING = 'https://thumbgate.ai';
  const REPO = 'https://github.com/IgorGanapolsky/ThumbGate';

  switch (angle) {
    case 'hypothetical':
      return [
        'Hypothetical: it is late and your coding agent runs `git push --force` on main.',
        '',
        "With ThumbGate's PreToolUse hook wired into Claude Code, a default install denies that command before it runs.",
        '',
        LANDING,
      ].join('\n');

    case 'educational':
      return [
        'Prompts and pre-action checks do different jobs for AI coding agents.',
        '',
        'A prompt asks: "Please don\'t force-push to main."',
        'A pre-action check reads the command before it runs and can refuse it.',
        '',
        'The first is an instruction the model may miss. The second runs outside the model.',
      ].join('\n');

    case 'product-demo':
      return [
        'How ThumbGate works:',
        '',
        '1. Your agent proposes a tool call',
        '2. A PreToolUse hook checks it before it runs',
        '3. Catastrophic commands and secret leaks are denied by default',
        '4. Checks learned from your thumbs-down warn by default, so the call can still run',
        '',
        'Claude Code: claude plugin install thumbgate --marketplace IgorGanapolsky/ThumbGate',
        LANDING,
      ].join('\n');

    case 'hot-take':
      return [
        'Opinion: a CLAUDE.md file alone is not enough to keep an AI coding agent in line.',
        '',
        'Instructions in markdown are guidance. The model can miss them, especially in a long session.',
        '',
        'Put the rules you cannot afford to lose in a check that runs before the tool call.',
      ].join('\n');

    case 'community':
      return [
        'A question for people who run AI coding agents:',
        '',
        'What is the most dangerous command yours has tried to run?',
        '',
        'We are building ThumbGate to check commands before they run, and would like to hear real cases.',
      ].join('\n');

    case 'tip':
      return [
        'Quick tip for Claude Code users:',
        '',
        'Add a PreToolUse hook that reads each Bash command for `git push --force` before it runs.',
        '',
        'ThumbGate does this out of the box, and your thumbs-down adds checks of your own.',
        '',
        LANDING,
        `Source: ${REPO}`,
      ].join('\n');

    case 'stats':
      // Refuse to emit a zero-stats post; fall back to an evergreen angle.
      if (suppressed) {
        const fallback = pickStatsFallbackAngle();
        return generatePost(fallback);
      }
      return post;

    default:
      // When the caller requested an unknown angle and stats are empty, do
      // NOT silently hand back a zero-stats post. Route through the same
      // fallback chain as the 'stats' angle.
      if (suppressed) {
        const fallback = pickStatsFallbackAngle();
        return generatePost(fallback);
      }
      return post;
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
