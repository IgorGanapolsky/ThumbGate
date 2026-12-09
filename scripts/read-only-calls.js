'use strict';

// Calls that only read: a script named for reading and a plain GET. 9 Dec 2026 field report: a sign-in check and a
// stats script were treated as high-risk and denied through an unrelated lesson. Anything that chains, writes,
// uploads or picks a non-GET method stays high-risk.

function isReadOnlyScriptRun(command) {
  const m = /\b(?:npm|yarn|pnpm)\s+(?:run\s+)?([\w:.-]+)/.exec(command);
  if (!m || /\binstall\b|\bexec\b|\bdlx\b/.test(command)) return false;
  return /^(?:test(?::[\w.-]+)?|lint(?::[\w.-]+)?|check(?::[\w.-]+)?|stats?|status|list|show|doctor|verify(?::[\w.-]+)?|audit|report|whoami|version|help)$/i.test(m[1])
    && !/[;&|><`$]|--(?:write|fix|force|apply)\b/.test(command);
}

function isPlainGetRequest(command) {
  if (/[;&|`]|\$\(|>/.test(command)) return false;
  if (!/^\s*curl\b/.test(command)) return false; // wget saves a file by default
  // Anything that sends a body, picks a non-GET method, uploads or writes a file is a side effect.
  return !/(?:^|\s)(?:-X\s*(?!GET\b|HEAD\b)\S+|--request\s+(?!GET\b|HEAD\b)\S+|-d\b|--data\S*|--json\b|-F\b|--form\S*|-T\b|--upload-file\b|-o\b|--output\b|-O\b|--remote-name\b|--post\S*)/i.test(command);
}

module.exports = { isReadOnlyScriptRun, isPlainGetRequest };
