#!/usr/bin/env node
'use strict';

/**
 * hook-coexistence-doctor.js
 *
 * Reports how ThumbGate's Claude Code PreToolUse hook coexists with the host.
 * It WARNS only. Nothing here prevents a foreign hook from rewriting a
 * command ThumbGate allowed. ThumbGate's own hook cannot close that gap; it
 * stays until the executor itself verifies the final decision.
 *
 *  1. Foreign PreToolUse hooks in the settings files this check reads
 *     (~/.claude/settings.json, .claude/settings.json,
 *     .claude/settings.local.json). Coverage is bounded: managed-settings,
 *     plugin and --settings hooks are NOT inspected. Measured on Claude Code
 *     2.1.332 (external harness, oxdeai/oxdeai examples/claude-code-cli-hooks,
 *     3 runs per case, judged by what reached disk): when two hooks return
 *     updatedInput, the hook that finishes last wins, so a hook finishing
 *     after ThumbGate can rewrite a command ThumbGate allowed. A later deny
 *     still blocks.
 *  2. Whether any read settings file wires ThumbGate's PreToolUse hook at all
 *     (reported as a field; the readiness report already fails doctor on it).
 *  3. Host-level paths where ThumbGate hooks never run. Documented by
 *     Anthropic (https://code.claude.com/docs/en/cli-reference): --safe-mode
 *     starts without user/project hooks (managed policy hooks still load),
 *     --bare skips hook discovery entirely. The external harness observed
 *     --safe-mode (denied command ran, 3/3); its --bare run was inconclusive,
 *     so --bare rests on the documentation alone.
 *
 * Advisory only: this module never changes a decision and never flips
 * `thumbgate doctor` to failing on its own.
 */

const fs = require('fs');
const path = require('path');

const LAST_FINISH_WINS_SOURCE =
  'measured on Claude Code 2.1.332 by an external harness (oxdeai/oxdeai examples/claude-code-cli-hooks, 2026-11-28)';
const CLI_REFERENCE_URL = 'https://code.claude.com/docs/en/cli-reference';

function readJsonIfExists(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return { __parseError: true };
  }
}

// Flatten settings.hooks.PreToolUse entries into hook command strings.
function preToolUseCommands(settings) {
  if (!settings || typeof settings !== 'object' || settings.__parseError) return [];
  const hooks = settings.hooks;
  if (!hooks || typeof hooks !== 'object') return [];
  const groups = hooks.PreToolUse;
  if (!Array.isArray(groups)) return [];
  const commands = [];
  for (const group of groups) {
    const list = group && Array.isArray(group.hooks) ? group.hooks : [];
    for (const hook of list) {
      if (hook && hook.type === 'command' && typeof hook.command === 'string') {
        commands.push(hook.command);
      }
    }
  }
  return commands;
}

// A command counts as ThumbGate only when its entry point is ThumbGate: the hook script by file name, or the
// thumbgate CLI run directly or through a package runner. A path that merely contains the product name does not.
const THUMBGATE_HOOK_SCRIPTS = new Set(['hook-pre-tool-use.js']);
const PACKAGE_RUNNERS = new Set(['npx', 'bunx', 'pnpm', 'pnpx', 'yarn', 'npm']);

function isThumbgateCommand(command) {
  const tokens = String(command).trim().split(/\s+/).filter(Boolean).map((t) => t.replace(/^['"]|['"]$/g, ''));
  if (tokens.length === 0) return false;
  const base = (t) => t.split(/[\\/]/).pop().toLowerCase();
  const isCli = (t) => /^thumbgate(@\S*)?$/i.test(t);
  if (isCli(base(tokens[0]))) return true;
  if (PACKAGE_RUNNERS.has(base(tokens[0]))) return tokens.slice(1).some(isCli);
  // Commands the ThumbGate installer writes (scripts/hook-runtime.js, scripts/published-cli.js): the stable shim
  // `<home>/.thumbgate/bin/thumbgate-hook`, a source checkout's `node <root>/bin/cli.js gate-check`, and the
  // published-CLI fast path `[ -x <runtime>/.bin/thumbgate ] && exec ... || ... npm exec ... thumbgate`.
  if (tokens.some((t) => base(t) === 'thumbgate-hook')) return true;
  if (tokens.some((t) => base(t) === 'cli.js') && tokens.includes('gate-check')) return true;
  if (tokens[0] === '[' && tokens.some((t) => /[\\/]/.test(t) && base(t) === 'thumbgate')) return true;
  return tokens.some((t) => THUMBGATE_HOOK_SCRIPTS.has(base(t)));
}

// settings.enabledPlugins is { "<plugin>@<marketplace>": true }. Only the ThumbGate marketplace plugin counts.
function hasEnabledThumbgatePlugin(settings) {
  const enabled = settings && typeof settings === 'object' && !settings.__parseError ? settings.enabledPlugins : null;
  if (!enabled || typeof enabled !== 'object') return false;
  return Object.entries(enabled).some(([id, on]) => on === true && /^thumbgate@/i.test(id));
}

function settingsFiles(projectRoot, env) {
  const home = env.HOME || env.USERPROFILE || null;
  const files = [];
  if (home) {
    files.push(path.join(home, '.claude', 'settings.json'));
  }
  files.push(path.join(projectRoot, '.claude', 'settings.json'));
  files.push(path.join(projectRoot, '.claude', 'settings.local.json'));
  return files;
}

function coexistenceReport(projectRoot = process.cwd(), env = process.env) {
  const files = [];
  const foreignPreToolUseHooks = [];
  let thumbgateWired = false;
  let pluginEnabled = false;

  for (const filePath of settingsFiles(projectRoot, env)) {
    const settings = readJsonIfExists(filePath);
    // The Claude Code plugin (/plugin install thumbgate@...) carries its own hooks/hooks.json, so enabling it wires the hook.
    if (hasEnabledThumbgatePlugin(settings)) {
      pluginEnabled = true;
      thumbgateWired = true;
    }
    const entry = {
      path: filePath,
      exists: settings !== null,
      parseError: Boolean(settings && settings.__parseError),
      thumbgateHooks: [],
      foreignHooks: [],
    };
    if (entry.exists && !entry.parseError) {
      for (const command of preToolUseCommands(settings)) {
        if (isThumbgateCommand(command)) {
          entry.thumbgateHooks.push(command);
          thumbgateWired = true;
        } else {
          entry.foreignHooks.push(command);
          foreignPreToolUseHooks.push({ file: filePath, command });
        }
      }
    }
    files.push(entry);
  }

  const warnings = [];
  for (const foreign of foreignPreToolUseHooks) {
    warnings.push(
      `Another PreToolUse hook is installed (${foreign.command} in ${foreign.file}). ` +
        `When two hooks return updatedInput, the one that finishes last wins (${LAST_FINISH_WINS_SOURCE}), ` +
        'so a hook finishing after ThumbGate can rewrite a command ThumbGate allowed. A later deny still blocks. ' +
        'This warning cannot prevent a rewrite, and the ThumbGate hook alone cannot close this gap. It stays until the executor itself verifies the final decision.'
    );
  }
  const notes = [
    `claude --safe-mode starts without user/project hooks (managed policy hooks still load), and claude --bare skips hook discovery entirely, so ThumbGate does not run on either path. Documented: ${CLI_REFERENCE_URL}. The external harness observed --safe-mode (denied command ran, 3/3); its --bare run was inconclusive, so --bare rests on the documentation.`,
    'ThumbGate answers hooks with JSON decisions, not exit code 1: a hook exiting 1 is treated as an error and the call goes through (' +
      LAST_FINISH_WINS_SOURCE +
      ').',
    'Coverage: this check reads ~/.claude/settings.json, .claude/settings.json and .claude/settings.local.json only; managed-settings, plugin and --settings hooks are not inspected, except that the ThumbGate plugin itself is detected from enabledPlugins.',
  ];

  return {
    files,
    thumbgateWired,
    pluginEnabled,
    foreignPreToolUseHooks,
    warnings,
    notes,
  };
}

function formatCoexistence(report) {
  const lines = [];
  lines.push('Hook coexistence (Claude Code):');
  lines.push(`  ThumbGate PreToolUse hook wired: ${report.thumbgateWired ? (report.pluginEnabled ? 'yes (Claude Code plugin)' : 'yes') : 'NO'}`);
  if (report.foreignPreToolUseHooks.length === 0) {
    lines.push('  Other PreToolUse hooks: none found');
  } else {
    lines.push(`  Other PreToolUse hooks: ${report.foreignPreToolUseHooks.length}`);
  }
  for (const warning of report.warnings) {
    lines.push(`  ⚠ ${warning}`);
  }
  for (const note of report.notes) {
    lines.push(`  note: ${note}`);
  }
  const parseErrors = report.files.filter((f) => f.parseError);
  for (const file of parseErrors) {
    lines.push(`  ⚠ Could not parse ${file.path} (invalid JSON); hooks in it were not inspected.`);
  }
  return lines.join('\n');
}

module.exports = {
  coexistenceReport,
  formatCoexistence,
  preToolUseCommands,
  isThumbgateCommand,
};

if (require.main === module) {
  const report = coexistenceReport();
  process.stdout.write(formatCoexistence(report) + '\n');
}
