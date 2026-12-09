'use strict';

// Calls that only read: a script named for reading and a plain GET. 9 Dec 2026 field report: a sign-in check and a
// stats script were treated as high-risk and denied through an unrelated lesson. Anything that chains, writes,
// uploads or picks a non-GET method stays high-risk.

// A line break runs a second command just like `;` does, so any of these characters means "not a single read".
const CHAINING = /[;&|><`$\n\r]/;

function isReadOnlyScriptRun(command) {
  const text = String(command || '');
  const m = /\b(?:npm|yarn|pnpm)\s+(?:run\s+)?([\w:.-]+)/.exec(text);
  if (!m || /\binstall\b|\bexec\b|\bdlx\b/.test(text)) return false;
  return /^(?:test(?::[\w.-]+)?|lint(?::[\w.-]+)?|check(?::[\w.-]+)?|stats?|status|list|show|doctor|verify(?::[\w.-]+)?|audit|report|whoami|version|help)$/i.test(m[1])
    && !CHAINING.test(text) && !/--(?:write|fix|force|apply)\b/.test(text);
}

// Long options that send a body, change the method, upload, or write or read a file or config.
const CURL_SIDE_EFFECT_LONG = /^--(?:data|json|form|upload-file|output|remote-name|remote-header-name|post|request|config|dump-header|cookie-jar|trace|stderr|create-dirs|next|continue-at|write-out|netrc-file|libcurl)/i;
// Short options whose letter, alone or inside a cluster (-fsSLo) or with an attached value (-dsecret=1), writes or sends.
const CURL_SIDE_EFFECT_SHORT = /[dFTDoOcKX]/;

function isPlainGetRequest(command) {
  const text = String(command || '');
  if (CHAINING.test(text) || !/^\s*curl\s/.test(text)) return false; // wget saves a file by default
  const tokens = text.trim().split(/\s+/).slice(1);
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.startsWith('--')) {
      if (CURL_SIDE_EFFECT_LONG.test(t)) return false;
    } else if (t.startsWith('-') && t.length > 1) {
      if (/^-X(?:GET|HEAD)$/i.test(t) || (t === '-X' && /^(?:GET|HEAD)$/i.test(tokens[i + 1] || ''))) { if (t === '-X') i += 1; continue; }
      if (CURL_SIDE_EFFECT_SHORT.test(t)) return false;
    }
  }
  return true;
}

module.exports = { isReadOnlyScriptRun, isPlainGetRequest };
