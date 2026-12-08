'use strict';

const fs = require('fs');

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * "This week: X blocked, Y rules created from your thumbs-downs." Built from files already on disk:
 * BLOCK lines in ~/.thumbgate/blocks.log and the promotion log of the learned rules. Returns null when
 * both counts are 0, so a quiet week prints nothing. Never throws.
 */
function weeklyLoopLine({ now = Date.now(), blockLogPath, autoGatesPath } = {}) {
  try {
    const since = now - WEEK_MS;
    let blocked = 0;
    const logPath = blockLogPath || require('./block-log').blockLogPath();
    // The log rolls over to blocks.log.1 at 1 MB, so read both or the count resets after a rollover.
    for (const file of [logPath, `${logPath}.1`]) {
      try {
        for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
          const m = /^(\d{4}-\d\d-\d\dT[\d:.]+Z) BLOCK /.exec(line);
          if (m && Date.parse(m[1]) >= since) blocked += 1;
        }
      } catch { /* no such log */ }
    }
    let created = 0;
    try {
      const data = JSON.parse(fs.readFileSync(autoGatesPath || require('./auto-promote-gates').getAutoGatesPath(), 'utf8'));
      for (const p of Array.isArray(data.promotionLog) ? data.promotionLog : []) {
        if (p && typeof p.type === 'string' && p.type.startsWith('new') && Date.parse(p.timestamp) >= since) created += 1;
      }
    } catch { /* no learned rules yet */ }
    if (!blocked && !created) return null;
    const rules = `${created} rule${created === 1 ? '' : 's'} created from your thumbs-downs`;
    return `This week: ${blocked} blocked, ${rules}.`;
  } catch {
    return null;
  }
}

module.exports = { weeklyLoopLine };
