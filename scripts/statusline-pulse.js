#!/usr/bin/env node
'use strict';

/**
 * Gamified thumbs: how loud the 👍/👎 counters should look right now.
 * A fresh thumb lights up in its own color (green for up, red for down) and, when the
 * status line is re-run on a timer (Claude Code `refreshInterval`), flashes by the second.
 * Pure function of (latest thumb, now) so the shell and the tests agree.
 */

const FLASH_MS = 8 * 1000;     // flashing window right after a thumb
const GLOW_MS = 60 * 1000;     // steady highlight afterwards

function computePulse({ signal, at, now = Date.now(), flash = true } = {}) {
  const t = typeof at === 'number' ? at : Date.parse(at || '');
  if ((signal !== 'up' && signal !== 'down') || !Number.isFinite(t)) return { kind: 'none', phase: 0 };
  const age = now - t;
  if (age < 0 || age >= GLOW_MS) return { kind: 'none', phase: 0 };
  const side = signal;
  if (age < FLASH_MS) {
    const phase = flash ? Math.floor(age / 1000) % 2 : 0;
    return { kind: `${side}-flash`, side, phase, ageMs: age };
  }
  return { kind: `${side}-glow`, side, phase: 0, ageMs: age };
}

// ANSI for a counter: flash phase 0 = bold reverse video, phase 1 = bold color; glow = bold bright color.
function pulseStyle(pulse) {
  if (!pulse || pulse.kind === 'none') return '';
  const color = pulse.side === 'up' ? '\u001b[92m' : '\u001b[91m';
  if (pulse.kind.endsWith('-flash') && pulse.phase === 0) return `\u001b[1m\u001b[7m${color}`;
  return `\u001b[1m${color}`;
}

if (process.argv[1] && require('node:path').resolve(process.argv[1]) === __filename) {
  try {
    const { computeHumanCounts } = require('./statusline-human-counts');
    const counts = computeHumanCounts();
    const env = process.env;
    const now = env.THUMBGATE_STATUSLINE_NOW ? Number(env.THUMBGATE_STATUSLINE_NOW) : Date.now();
    const effects = require('./statusline-effects').resolveEffects(env);
    const off = !effects.gamify;
    const pulse = off || !counts.latestThumb ? { kind: 'none', phase: 0 }
      : computePulse({ ...counts.latestThumb, now, flash: effects.flash });
    process.stdout.write(JSON.stringify({ ...pulse, style: pulseStyle(pulse) }));
  } catch (_) { process.stdout.write('{}'); }
}

module.exports = { computePulse, pulseStyle, FLASH_MS, GLOW_MS };
