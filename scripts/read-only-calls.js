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

// Long options that send a body, change the method, upload, or write or read a file or config. --request is handled
// separately so that GET and HEAD stay allowed.
const CURL_SIDE_EFFECT_LONG = /^--(?:data|json|form|upload-file|output|remote-name|remote-header-name|post|config|dump-header|cookie-jar|trace|stderr|create-dirs|next|continue-at|write-out|netrc-file|libcurl)/i;
// Short options that write or send, alone or inside a cluster (-fsSLo): data, form, upload, dump, output, cookie jar.
const CURL_SIDE_EFFECT_SHORT = new Set(['d', 'F', 'T', 'D', 'o', 'O', 'c', 'K']);
// Short options that take a value: the rest of the token (-HContent-Type:x) or the next token is that value, not more flags.
const CURL_VALUE_SHORT = new Set(['H', 'u', 'A', 'e', 'b', 'm', 'x', 'U', 'E', 'r', 'C', 'y', 'Y', 'z', 't', 'P', 'Q', 'w']);
const SAFE_METHOD = /^(?:GET|HEAD)$/i;

function isPlainGetRequest(command) {
  const text = String(command || '');
  if (CHAINING.test(text) || !/^\s*curl\s/.test(text)) return false; // wget saves a file by default
  const tokens = text.trim().split(/\s+/).slice(1);
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.startsWith('--')) {
      if (/^--request(?:=|$)/i.test(t)) {
        const value = t.includes('=') ? t.slice(t.indexOf('=') + 1) : tokens[i + 1] || '';
        if (!SAFE_METHOD.test(value)) return false;
        if (!t.includes('=')) i += 1;
      } else if (CURL_SIDE_EFFECT_LONG.test(t)) return false;
    } else if (t.startsWith('-') && t.length > 1) {
      for (let j = 1; j < t.length; j += 1) {
        const c = t[j];
        if (c === 'X') {
          const value = t.slice(j + 1) || tokens[i + 1] || '';
          if (!SAFE_METHOD.test(value)) return false;
          if (j === t.length - 1) i += 1;
          break;
        }
        if (CURL_SIDE_EFFECT_SHORT.has(c)) return false;
        if (CURL_VALUE_SHORT.has(c)) {
          if (j === t.length - 1) i += 1; // value is the next token
          break; // otherwise the rest of this token is the value
        }
      }
    }
  }
  return true;
}

module.exports = { isReadOnlyScriptRun, isPlainGetRequest };
