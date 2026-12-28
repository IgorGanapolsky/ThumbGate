'use strict';

/**
 * Optional feedback-loop display effects (colored/flashing thumbs, status bar progress line,
 * local dashboard progress card). Every effect is on by default; each can be turned off
 * independently or all at once via the master switch.
 * Precedence: env var, then ~/.thumbgate/statusline-effects.json, then on.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const EFFECT_KEYS = Object.freeze(['gamify', 'flash', 'statusProgress', 'dashboardProgress']);

function settingsPath(env = process.env) {
  return path.join(env.HOME || env.USERPROFILE || os.homedir(), '.thumbgate', 'statusline-effects.json');
}

function readSettings(env = process.env) {
  try { return JSON.parse(fs.readFileSync(settingsPath(env), 'utf8')) || {}; } catch (_) { return {}; }
}

function resolveFlag(envValue, fileValue) {
  if (envValue !== undefined) return String(envValue).trim() !== '0';
  return fileValue !== false;
}

function resolveAllEffects(env = process.env) {
  const file = readSettings(env);
  const gamify = resolveFlag(env.THUMBGATE_STATUSLINE_GAMIFY, file.gamify);
  const flash = gamify && resolveFlag(env.THUMBGATE_STATUSLINE_FLASH, file.flash);
  const statusProgress = gamify && resolveFlag(env.THUMBGATE_STATUSLINE_PROGRESS, file.statusProgress);
  const dashboardProgress = gamify && resolveFlag(env.THUMBGATE_DASHBOARD_PROGRESS, file.dashboardProgress);
  return { gamify, flash, statusProgress, dashboardProgress };
}

function resolveEffects(env = process.env) {
  const { gamify, flash } = resolveAllEffects(env);
  return { gamify, flash };
}

function saveEffects(patch, env = process.env) {
  const clean = {};
  for (const key of EFFECT_KEYS) {
    if (patch && typeof patch[key] === 'boolean') clean[key] = patch[key];
  }
  const next = { ...readSettings(env), ...clean };
  fs.mkdirSync(path.dirname(settingsPath(env)), { recursive: true });
  fs.writeFileSync(settingsPath(env), `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

function readFlagValue(args, flag) {
  const idx = args.indexOf(flag);
  if (idx < 0) return { idx: -1, val: null };
  const val = args[idx + 1];
  return { idx, val: val === 'on' || val === 'off' ? val : null };
}

// thumbgate statusline-effects [on|off] [--flash on|off] [--progress on|off] [--dashboard-progress on|off]
function runCli(args = [], env = process.env, out = (s) => process.stdout.write(`${s}\n`)) {
  const flashFlag = readFlagValue(args, '--flash');
  const progressFlag = readFlagValue(args, '--progress');
  const dashFlag = readFlagValue(args, '--dashboard-progress');
  const consumed = new Set();
  for (const f of [flashFlag, progressFlag, dashFlag]) {
    if (f.idx >= 0) {
      consumed.add(f.idx);
      consumed.add(f.idx + 1);
    }
  }
  const main = args.find((a, i) => !consumed.has(i) && /^(on|off)$/.test(a));
  const patch = {};
  if (main) patch.gamify = main === 'on';
  if (flashFlag.val) patch.flash = flashFlag.val === 'on';
  if (progressFlag.val) patch.statusProgress = progressFlag.val === 'on';
  if (dashFlag.val) patch.dashboardProgress = dashFlag.val === 'on';
  if (Object.keys(patch).length) saveEffects(patch, env);
  const now = resolveAllEffects(env);
  out(
    `Status line effects: ${now.gamify ? 'on' : 'off'} (colored thumbs), `
    + `flashing: ${now.flash ? 'on' : 'off'}, `
    + `progress line: ${now.statusProgress ? 'on' : 'off'}, `
    + `dashboard progress: ${now.dashboardProgress ? 'on' : 'off'}`
  );
  out('Change with: thumbgate statusline-effects on|off [--flash on|off] [--progress on|off] [--dashboard-progress on|off]');
  return now;
}

module.exports = { EFFECT_KEYS, settingsPath, readSettings, resolveEffects, resolveAllEffects, saveEffects, runCli };
