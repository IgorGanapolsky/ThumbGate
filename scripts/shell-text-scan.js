'use strict';

// Linear-time helpers for scanning shell command text. They replace regexes
// that CodeQL flagged as polynomial (js/polynomial-redos) in gates-engine.js.
// tests/shell-text-scan.test.js checks them against the old regexes.

// The lead is a lookbehind so a failed attempt never consumes the separator in front of the next `jq`.
const JQ_START_RE = /(?<=^|[\s;&|(])jq\s+/g;
const JQ_FLAG_RE = /-[A-Za-z]+\s+/y;

// First quoted jq filter: jq [-flags...] '<filter>' (or "<filter>").
function jqFilterOf(text) {
  const s = String(text || '');
  JQ_START_RE.lastIndex = 0;
  while (JQ_START_RE.exec(s)) {
    let i = JQ_START_RE.lastIndex;
    JQ_FLAG_RE.lastIndex = i;
    while (JQ_FLAG_RE.test(s)) i = JQ_FLAG_RE.lastIndex;
    const quote = s[i];
    if (quote === "'" || quote === '"') {
      const end = s.indexOf(quote, i + 1);
      if (end !== -1) return s.slice(i + 1, end);
    }
  }
  return undefined;
}

const ASSIGN_PIECE_RE = /\s*\.[A-Za-z_][\w.]*\s*\|?=[^{}|;]*/y;

// True when the filter is only plain assignments joined by pipes:
// .model = "opus" | .theme |= "dark"
function isPlainAssignmentFilter(filter) {
  const s = String(filter);
  let i = 0;
  for (;;) {
    ASSIGN_PIECE_RE.lastIndex = i;
    if (!ASSIGN_PIECE_RE.test(s)) return false;
    i = ASSIGN_PIECE_RE.lastIndex;
    if (i === s.length) return true;
    if (s[i] !== '|') return false;
    i += 1;
  }
}

const SETTINGS_NAMES = ['.claude/settings.json', '.claude/settings.local.json'];

// Same result as text.match(/\S*\.claude\/settings(?:\.local)?\.json/g):
// for each word, the text up to the end of its last settings-file name.
function settingsPathsIn(text) {
  const out = [];
  for (const word of String(text || '').split(/\s+/)) {
    let end = -1;
    for (const name of SETTINGS_NAMES) {
      const at = word.lastIndexOf(name);
      if (at !== -1) end = Math.max(end, at + name.length);
    }
    if (end !== -1) out.push(word.slice(0, end));
  }
  return out;
}

module.exports = { jqFilterOf, isPlainAssignmentFilter, settingsPathsIn };
