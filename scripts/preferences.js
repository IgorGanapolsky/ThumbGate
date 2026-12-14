'use strict';

// Local personalization surface. Read by session-review and improve.
// Defaults are conservative. User can edit the JSON directly.

const fs = require('node:fs');
const path = require('node:path');

const FILE = 'preferences.json';

const DEFAULTS = {
  version: 1,
  strictness: 'warn',          // 'warn' | 'block'
  autoApplyTighten: false,     // never loosen unattended
  sessionReview: 'propose',    // 'propose' | 'apply'
  skillInjection: true,        // inject relevant skills into foresight
  maxActiveSkills: 5,
};

function pathFor(feedbackDir) {
  return path.join(feedbackDir || path.join(process.cwd(), '.thumbgate'), FILE);
}

function load(feedbackDir) {
  const file = pathFor(feedbackDir);
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { ...DEFAULTS, ...data };
  } catch {
    return { ...DEFAULTS };
  }
}

function save(feedbackDir, prefs) {
  const file = pathFor(feedbackDir);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ ...DEFAULTS, ...prefs }, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
  return file;
}

module.exports = { load, save, pathFor, DEFAULTS, FILE };
