'use strict';

/**
 * Optional status line effects (colored/flashing thumbs). On by default; a person can turn
 * them off, or turn off only the flashing. Order: env var, then ~/.thumbgate/statusline-effects.json, then on.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function settingsPath(env = process.env) {
  return path.join(env.HOME || env.USERPROFILE || os.homedir(), '.thumbgate', 'statusline-effects.json');
}

function readSettings(env = process.env) {
  try { return JSON.parse(fs.readFileSync(settingsPath(env), 'utf8')) || {}; } catch (_) { return {}; }
}

function resolveEffects(env = process.env) {
  const file = readSettings(env);
  const gamify = env.THUMBGATE_STATUSLINE_GAMIFY !== undefined ? env.THUMBGATE_STATUSLINE_GAMIFY !== '0' : file.gamify !== false;
  const flash = env.THUMBGATE_STATUSLINE_FLASH !== undefined ? env.THUMBGATE_STATUSLINE_FLASH !== '0' : file.flash !== false;
  return { gamify, flash: gamify && flash };
}

function saveEffects(patch, env = process.env) {
  const next = { ...readSettings(env), ...patch };
  fs.mkdirSync(path.dirname(settingsPath(env)), { recursive: true });
  fs.writeFileSync(settingsPath(env), `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

// thumbgate statusline-effects [on|off] [--flash on|off]
function runCli(args = [], env = process.env, out = (s) => process.stdout.write(`${s}\n`)) {
  const flagIdx = args.indexOf('--flash');
  const flashVal = flagIdx >= 0 ? args[flagIdx + 1] : null;
  const main = args.find((a, i) => (flagIdx < 0 || (i !== flagIdx && i !== flagIdx + 1)) && /^(on|off)$/.test(a));
  const patch = {};
  if (main) patch.gamify = main === 'on';
  if (flashVal === 'on' || flashVal === 'off') patch.flash = flashVal === 'on';
  if (Object.keys(patch).length) saveEffects(patch, env);
  const now = resolveEffects(env);
  out(`Status line effects: ${now.gamify ? 'on' : 'off'} (colored thumbs), flashing: ${now.flash ? 'on' : 'off'}`);
  out('Change with: thumbgate statusline-effects on|off [--flash on|off]');
  return now;
}

module.exports = { settingsPath, resolveEffects, saveEffects, runCli };
