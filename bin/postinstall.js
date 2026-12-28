#!/usr/bin/env node
'use strict';

/**
 * Post-install banner — the ONE place every npm user sees ThumbGate.
 * Prints to stderr so it never contaminates piped output.
 * Respects THUMBGATE_NO_NUDGE=1 and CI environments.
 * The banner itself uses no network and starts nothing. One repair runs first, on a global install only, when
 * ~/.gemini/settings.json holds ThumbGate hooks from <= 1.104.0 that Gemini CLI never ran (`thumbgate update` in those
 * releases ends at `npm install -g`, so nothing else of the new version runs). The repair rewrites those hooks and
 * installs the hook launcher they call under ~/.thumbgate/bin; if the runtime copy in ~/.thumbgate/runtime is older,
 * that may start the background update (off with THUMBGATE_NO_AUTO_UPDATE=1).
 */

function repairOldGeminiHooks(env = process.env) {
  if (env.npm_config_global !== 'true') return;
  try {
    const fs = require('node:fs');
    const path = require('node:path');
    // Under sudo with the person's HOME, new files there would be root's: leave it to their next ThumbGate command.
    if (process.getuid?.() === 0 && fs.statSync(env.HOME).uid !== 0) return;
    if (require('../scripts/mcp-config').isSourceCheckout(path.join(__dirname, '..'))) return;
    require('../scripts/google-agent-hooks').repairGeminiHooks({ env });
  } catch { /* the next ThumbGate command repairs them */ }
}

repairOldGeminiHooks();

const isCI = !!(process.env.CI || process.env.CONTINUOUS_INTEGRATION || process.env.GITHUB_ACTIONS);
const isQuiet = process.env.THUMBGATE_NO_NUDGE === '1' || process.env.npm_config_loglevel === 'silent';

if (isCI || isQuiet) process.exit(0);

const DASHBOARD_URL = 'https://thumbgate.ai/dashboard?utm_source=npm&utm_medium=postinstall&utm_campaign=dashboard_nudge';
const TEAM_PILOT_URL = 'https://thumbgate.ai/pilot?utm_source=npm&utm_medium=postinstall&utm_campaign=team_pilot';

process.stderr.write(`
  ╭─────────────────────────────────────────────────────╮
  │  ThumbGate installed — full features for 7 days.    │
  │                                                     │
  │  Start now:  npx thumbgate init                     │
  │  Updates:    npx thumbgate subscribe you@company.com│
  │                                                     │
  │  Free after trial: 3 rules, 2 captures/day.        │
  │  Teams: request a 14-day pilot at thumbgate.ai/pilot│
  ╰─────────────────────────────────────────────────────╯

  Trial unlocks: unlimited rules and thumbs, recall, lesson search
  and DPO export. After 7 days, free tier limits apply.
  Subscribe for the 5-min setup guide + weekly tips:
  npx thumbgate subscribe you@company.com

  Dashboard: ${DASHBOARD_URL}
  Team pilot: ${TEAM_PILOT_URL}

`);
