#!/usr/bin/env node
'use strict';

/**
 * auto-mode-doctor.js
 *
 * Reports how ThumbGate fits Claude Code auto mode. Advisory only: it never
 * changes a decision and never makes `thumbgate doctor` fail on its own.
 *
 * Facts it relies on:
 *  - Anthropic, "Auto mode is now the default in Claude Code for Pro, Max,
 *    Ultra, and Team plans" (Aug 7, 2026, updated Oct 22, 2026):
 *    https://claude.com/resources/articles/auto-mode-default-in-claude-code
 *    - A pinned `defaultMode` keeps your mode; admins can pin it in managed
 *      settings or turn auto mode off with `disableAutoMode`.
 *    - "Permission rules still fire before the classifier in auto mode, except
 *      for allow rules broad enough to grant arbitrary code execution
 *      (e.g. python:*)." Those are set aside in auto mode, not deleted.
 *  - Measured by us on Claude Code 2.1.332 (`claude -p --permission-mode auto`):
 *    a PreToolUse hook "allow" skips the auto-mode classifier, and a hook
 *    "deny" still blocks. That is why ThumbGate's 👍 auto-approve leaves
 *    interpreters and package runners to the classifier in auto mode.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const ARTICLE_URL = 'https://claude.com/resources/articles/auto-mode-default-in-claude-code';

// Allow rules that grant arbitrary code execution. Claude Code sets these aside in auto mode.
const BROAD_ALLOW = /^Bash(?:\((?:\*|:\*|(?:node|nodejs|python\d*(?:\.\d+)?|ruby|perl|php|bash|sh|zsh|deno|bun|npx|uvx|pipx)(?::\*|\s\*|\*))\))?$/i;

function readJson(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return { __parseError: true };
  }
}

function managedSettingsPath(platform = process.platform) {
  if (platform === 'darwin') return '/Library/Application Support/ClaudeCode/managed-settings.json';
  if (platform === 'win32') return 'C:\\Program Files\\ClaudeCode\\managed-settings.json';
  return '/etc/claude-code/managed-settings.json';
}

function settingsFiles(projectRoot, env, platform) {
  // CLAUDE_CONFIG_DIR moves the user settings (https://code.claude.com/docs/en/settings).
  const userDir = env.CLAUDE_CONFIG_DIR || path.join(env.HOME || env.USERPROFILE || os.homedir(), '.claude');
  return [
    { scope: 'managed', path: managedSettingsPath(platform) },
    { scope: 'user', path: path.join(userDir, 'settings.json') },
    { scope: 'project', path: path.join(projectRoot, '.claude', 'settings.json') },
    { scope: 'local', path: path.join(projectRoot, '.claude', 'settings.local.json') },
  ];
}

function autoApproveOn(projectRoot, env) {
  try {
    return require('./thumbs-up-auto-approve').settings({ cwd: projectRoot, env }).enabled;
  } catch {
    return false;
  }
}

function autoModeReport(projectRoot = process.cwd(), env = process.env, platform = process.platform) {
  const files = [];
  const broadAllowRules = [];
  let defaultMode = null;
  let defaultModeScope = null;
  let disableAutoMode = false;

  for (const file of settingsFiles(projectRoot, env, platform)) {
    const settings = readJson(file.path);
    const entry = { ...file, exists: settings !== null, parseError: Boolean(settings && settings.__parseError) };
    files.push(entry);
    if (!settings || settings.__parseError) continue;
    const perms = settings.permissions && typeof settings.permissions === 'object' ? settings.permissions : {};
    // Managed settings win; otherwise the most specific file read last wins.
    if (typeof perms.defaultMode === 'string' && defaultModeScope !== 'managed') {
      defaultMode = perms.defaultMode;
      defaultModeScope = file.scope;
    }
    if (perms.disableAutoMode === 'disable' || perms.disableAutoMode === true
      || settings.disableAutoMode === 'disable' || settings.disableAutoMode === true) disableAutoMode = true;
    for (const rule of Array.isArray(perms.allow) ? perms.allow : []) {
      if (typeof rule === 'string' && BROAD_ALLOW.test(rule.trim())) broadAllowRules.push({ scope: file.scope, file: file.path, rule });
    }
  }

  let mode;
  if (disableAutoMode) mode = 'auto mode turned off by settings (disableAutoMode)';
  else if (defaultMode) mode = `pinned to "${defaultMode}" in ${defaultModeScope} settings`;
  else mode = 'not pinned: new sessions on Pro, Max, Ultra and Team plans may start in auto mode';

  const autoApprove = autoApproveOn(projectRoot, env);
  const autoLikely = !disableAutoMode && (!defaultMode || defaultMode === 'auto');
  const warnings = [];
  for (const b of broadAllowRules) {
    warnings.push(
      `Allow rule ${b.rule} (${b.scope} settings) grants arbitrary code execution. Claude Code sets rules like this aside in auto mode, ` +
        'so they apply only in other modes. ThumbGate\'s hard blocks still run before the classifier in every mode.'
    );
  }
  const notes = [
    'ThumbGate\'s PreToolUse hook runs before the auto-mode classifier: a ThumbGate block stops the call in auto mode too (measured on Claude Code 2.1.332).',
    autoApprove
      ? 'ThumbGate 👍 auto-approve is ON. A learned approval skips the auto-mode classifier, so in auto mode interpreters and package runners (python, node, npx...) are left to the classifier, and git commands that can discard work need an exact-command 👍.'
      : 'ThumbGate 👍 auto-approve is OFF, so ThumbGate never skips the auto-mode classifier.',
    `Source for auto mode behavior: ${ARTICLE_URL}`,
  ];

  return { mode, defaultMode, defaultModeScope, disableAutoMode, autoModeLikely: autoLikely, autoApprove, broadAllowRules, warnings, notes, files };
}

function formatAutoMode(report) {
  const lines = ['Claude Code auto mode:'];
  lines.push(`  Mode: ${report.mode}`);
  for (const w of report.warnings) lines.push(`  ⚠ ${w}`);
  for (const n of report.notes) lines.push(`  note: ${n}`);
  for (const f of report.files.filter((x) => x.parseError)) lines.push(`  ⚠ Could not parse ${f.path} (invalid JSON).`);
  return lines.join('\n');
}

module.exports = { autoModeReport, formatAutoMode, BROAD_ALLOW, managedSettingsPath };

if (require.main === module) {
  process.stdout.write(`${formatAutoMode(autoModeReport())}\n`);
}
