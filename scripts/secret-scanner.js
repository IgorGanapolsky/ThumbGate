#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

const MAX_SCAN_BYTES = 256 * 1024;
const SONAR_COMMAND = 'sonar';
let cachedSonarInstalled;

const SECRET_PATTERNS = [
  { id: 'anthropic_api_key', label: 'Anthropic API key', regex: /\bsk-ant-[a-z0-9_-]{20,}\b/gi },
  // Current OpenAI keys (`sk-proj-`, `sk-svcacct-`, `sk-admin-`) hold `-` and `_`, so the legacy
  // alphanumeric-only pattern below never matches them. Keep this one first for the precise label.
  { id: 'openai_project_key', label: 'OpenAI project key', regex: /\bsk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g },
  { id: 'openai_api_key', label: 'OpenAI API key', regex: /\bsk-[A-Za-z0-9]{24,}\b/g },
  { id: 'github_pat', label: 'GitHub personal access token', regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g },
  { id: 'github_fine_grained_pat', label: 'GitHub fine-grained token', regex: /\bgithub_pat_(?=[A-Za-z_]*\d)[A-Za-z0-9_]{20,}\b/g }, // a real one always holds digits; `github_pat_for_your_app` placeholders do not,
  { id: 'stripe_live_secret', label: 'Stripe live secret key', regex: /\bsk_live_[A-Za-z0-9]{16,}\b/g },
  { id: 'slack_token', label: 'Slack token', regex: /\bxox(?:a|b|p|r|s)-[A-Za-z0-9-]{10,}\b/g },
  { id: 'aws_access_key', label: 'AWS access key', regex: /\bAKIA[0-9A-Z]{16}\b/g },
  { id: 'jwt_token', label: 'JWT token', regex: /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}\b/g },
  { id: 'pem_private_key', label: 'Private key block', regex: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----[\s\S]+?-----END (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/g },
  {
    id: 'generic_assignment',
    label: 'Likely secret assignment',
    regex: /\b(?:api[_-]?key|secret|token|access[_-]?token|password|passwd|client[_-]?secret)\b\s*[:=]\s*["']?[A-Za-z0-9_./+=-]{16,}["']?/gi,
  },
];

const SECRET_FILE_PATTERNS = [
  { id: 'env_file', label: 'environment file', regex: /(^|\/)\.env(?:\.[^/]+)?$/i },
  { id: 'netrc_file', label: 'netrc credentials file', regex: /(^|\/)\.netrc$/i },
  { id: 'npmrc_file', label: 'npm credentials file', regex: /(^|\/)\.npmrc$/i },
  { id: 'pypirc_file', label: 'Python package credentials file', regex: /(^|\/)\.pypirc$/i },
  // Do not match *.pub — public keys are routinely read for SSH setup.
  { id: 'ssh_private_key', label: 'SSH private key', regex: /(^|\/)(?:id_rsa|id_ed25519|id_dsa|id_ecdsa)$/i },
  { id: 'ssh_private_key_path', label: 'SSH private key path', regex: /(^|\/)\.ssh\/id_[a-z0-9_-]+$/i },
  { id: 'aws_credentials', label: 'AWS credentials file', regex: /(^|\/)\.aws\/credentials$/i },
  { id: 'kubeconfig', label: 'Kubernetes config', regex: /(^|\/)\.kube\/config$/i },
  { id: 'docker_config', label: 'Docker config credentials', regex: /(^|\/)\.docker\/config\.json$/i },
  { id: 'gcloud_adc', label: 'GCP application default credentials', regex: /application_default_credentials\.json$/i },
  { id: 'pem_key_file', label: 'PEM key file', regex: /\.pem$/i },
];

// Env vars that commonly hold secrets. Used to catch exfil when the secret
// never appears as a literal in the command (e.g. echo $API_KEY | curl ...).
const SECRET_ENV_VAR_NAMES = new Set([
  'API_KEY',
  'APIKEY',
  'API-KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_ACCESS_KEY_ID',
  'AWS_SESSION_TOKEN',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'STRIPE_SECRET_KEY',
  'STRIPE_API_KEY',
  'NPM_TOKEN',
  'HF_TOKEN',
  'HUGGINGFACE_TOKEN',
  'DATABASE_URL',
  'DB_PASSWORD',
  'POSTGRES_PASSWORD',
  'MYSQL_PWD',
  'PRIVATE_KEY',
  'SECRET_KEY',
  'ACCESS_TOKEN',
  'AUTH_TOKEN',
  'CLIENT_SECRET',
  'SLACK_BOT_TOKEN',
  'DISCORD_TOKEN',
]);

function hasSecretEnvVarRef(text) {
  const input = String(text || '');
  const refRe = /\$\{?([a-z0-9_-]+)(?!\w)/gi;
  let match = refRe.exec(input);
  while (match) {
    if (SECRET_ENV_VAR_NAMES.has(match[1].toUpperCase())) return true;
    match = refRe.exec(input);
  }
  return false;
}

const BASH_SECRET_READ_PREFIXES = [
  'cat',
  'less',
  'more',
  'head',
  'tail',
  'grep',
  'rg',
  'sed',
  'awk',
  'cut',
  'sort',
  'uniq',
  'strings',
  'env',
  'printenv',
  'base64',
  'xxd',
  'od',
  'hexdump',
];

// Tools that can carry secret material off-box.
const OUTBOUND_FILE_COMMANDS = new Set(['curl', 'wget', 'http', 'https', 'httpie']);
const NETWORK_EXFIL_COMMANDS = new Set([
  'curl', 'wget', 'nc', 'ncat', 'netcat', 'scp', 'rsync', 'sftp', 'ftp', 'lftp',
  'http', 'https', 'httpie', 'rclone', 'aws', 'gsutil', 'az', 'gcloud',
]);
const SECRET_FILE_READ_COMMANDS = new Set([
  'cat', 'head', 'tail', 'less', 'more', 'base64', 'xxd', 'od', 'hexdump',
  'gzip', 'bzip2', 'xz', 'dd', 'pv', 'tee', 'type', 'bat',
]);
// Cloud / object-store verbs that upload local files off-box.
const CLOUD_UPLOAD_VERBS = new Set(['cp', 'mv', 'sync', 'copy', 'copyto', 'move', 'upload']);
const OUTBOUND_COMMAND_WRAPPERS = new Set(['command', 'env', 'nohup', 'sudo']);
const SHELL_QUOTES = new Set(['"', "'"]);
const SHELL_SEGMENT_SEPARATORS = new Set([';', '|', '&', '\n']);
const WRAPPER_OPTIONS_WITH_VALUE = {
  env: new Set(['-u', '--unset', '-C', '--chdir', '-S', '--split-string']),
  sudo: new Set([
    '-u', '--user', '-g', '--group', '-h', '--host', '-p', '--prompt',
    '-C', '--close-from', '-T', '--command-timeout', '-R', '--chroot',
    '-D', '--chdir',
  ]),
};
// Note: --data-raw does NOT treat @ as a file reference (curl man page).
// Keep it out so literal @payload strings are not false-positive scanned.
const CURL_DATA_FILE_OPTIONS = new Set([
  '-d',
  '--data',
  '--data-ascii',
  '--data-binary',
  '--data-urlencode',
  '--json',
]);
const CURL_FORM_FILE_OPTIONS = new Set(['-F', '--form']);
const CURL_UPLOAD_FILE_OPTIONS = new Set(['-T', '--upload-file']);
const WGET_POST_FILE_OPTIONS = new Set(['--post-file', '--body-file']);

const EDIT_LIKE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit']);
// Tools that only bring a file into the agent's own context. Any other tool that takes a path
// (an upload, a send) keeps every finding at full strength.
const READ_ONLY_FILE_TOOLS = new Set(['Read', 'Grep', 'Glob', 'LS', 'NotebookRead']);

// The "Likely secret assignment" pattern is a heuristic (a name like token/secret/password next
// to a 16+ character value). In a file that is only being read locally (Read, or a Bash
// sed/grep/cat with nothing that reaches the network) a match is usually a test stub or an
// example, so it warns instead of denying (warn-only first). Every high-confidence pattern
// (cloud keys, private keys, JWTs, live Stripe keys), every secret file path (.env, id_rsa) and
// every send stays a deny.
const READ_HEURISTIC_IDS = new Set(['generic_assignment']);

function markLocalReadHeuristic(finding) {
  if (!finding || !READ_HEURISTIC_IDS.has(finding.id)) return finding;
  return { ...finding, advisory: true, advisoryKind: 'local_read_heuristic' };
}

// A positive list, not "no known network tool": every segment must be one of these plain
// read/filter commands, so an interpreter (`| node -e …`), a shell or anything unknown voids it.
// Options that run another program (rg --pre, sort --compress-program) or sed scripts other than
// plain line/regex prints (sed can `e`xecute or `w`rite) void it too.
const LOCAL_READ_VERBS = new Set(['cd', 'cat', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'rg', 'sed', 'cut', 'sort', 'uniq', 'wc', 'nl', 'tr']);
const SED_PRINT_SCRIPT_RE = /^(?:(?:\d+|\$)(?:,(?:\d+|\$))?|\/[^/]*\/)p$/;
// `sed -i 's/old/new/g' file` edits a file in place and reaches nothing else (field report, 8 Dec 2026: a harmless sed
// was refused with no override). Only a plain substitution counts: the e flag runs the result and w writes elsewhere,
// so only g, I, i, p and a count may follow. Any other script, or a second one, is not a local edit.
const SED_SUBST_SCRIPT_RE = /^s([^\w\s\\])(?:\\.|(?!\1)[^\\])*\1(?:\\.|(?!\1)[^\\])*\1[gIip0-9]*$/;

function segmentIsLocalRead(segment) {
  const tokens = tokenizeCommand(segment);
  if (!tokens.length) return true;
  const verb = String(tokens[0]);
  if (!LOCAL_READ_VERBS.has(verb)) return false;
  const args = tokens.slice(1).map(String);
  if (args.some((arg) => /^--(?:pre|pre-glob|compress-program)\b/.test(arg))) return false;
  if (verb === 'sed') {
    const scripts = [];
    let inPlace = false;
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i];
      if (arg === '-n' || arg === '-E' || arg === '-r') continue;
      // In place: GNU `-i` / `-i.bak` / `--in-place`, and BSD `-i ''` (the empty suffix is its own argument).
      if (arg === '-i' || arg === '--in-place' || /^-i[^\s-]\S*$/.test(arg)) { inPlace = true; if (arg === '-i' && args[i + 1] === '') i += 1; continue; }
      if (arg === '-e') { scripts.push(args[i + 1] || ''); i += 1; continue; }
      if (arg.startsWith('-')) return false;
      if (!scripts.length) scripts.push(arg);
    }
    const accepted = inPlace ? SED_SUBST_SCRIPT_RE : SED_PRINT_SCRIPT_RE;
    if (!scripts.length || !scripts.every((script) => accepted.test(script))) return false;
  }
  return true;
}

function commandStaysLocal(command) {
  const text = String(command || '');
  if (/\/dev\/(?:tcp|udp)\//i.test(text) || /\$\(|`|<\(|>\(/.test(text)) return false;
  return splitCommandSegments(text).every(segmentIsLocalRead);
}
const SAFE_SECRET_STORAGE_DIRS = [
  '.resume_secrets',
  '.thumbgate/secrets',
  '.config/thumbgate',
];

function redactText(text) {
  if (!text) return '';
  let redacted = String(text);
  for (const pattern of SECRET_PATTERNS) {
    redacted = redacted.replace(pattern.regex, `[REDACTED:${pattern.id}]`);
  }
  return redacted;
}

function hashText(text) {
  if (!text) return null;
  const crypto = require('crypto');
  return crypto.createHash('sha256').update(String(text)).digest('hex');
}

function computeLineNumber(text, index) {
  const prefix = text.slice(0, index);
  return prefix.split('\n').length;
}

function uniqueFindings(findings) {
  const seen = new Set();
  return findings.filter((finding) => {
    const key = [
      finding.id,
      finding.line || '',
      finding.path || '',
      finding.source || '',
      finding.reason || '',
    ].join('|');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function hasSonarInstalled() {
  if (cachedSonarInstalled !== undefined) {
    return cachedSonarInstalled;
  }
  const status = spawnSync(SONAR_COMMAND, ['install', 'secrets', '--status'], {
    stdio: 'pipe',
    encoding: 'utf8',
    timeout: 5000,
  });
  cachedSonarInstalled = status.status === 0;
  return cachedSonarInstalled;
}

function resolveProvider(provider) {
  const configured = String(provider || process.env.THUMBGATE_SECRET_SCAN_PROVIDER || 'heuristic').trim().toLowerCase();
  if (configured === 'sonar') return 'sonar';
  if (configured === 'heuristic') return 'heuristic';
  if (configured === 'off') return 'off';
  const allowAutoSonar = process.env.THUMBGATE_SECRET_SCAN_AUTO_SONAR === '1';
  return allowAutoSonar && hasSonarInstalled() ? 'sonar' : 'heuristic';
}

function parseSonarOutput(output, source) {
  const text = String(output || '').trim();
  if (!text) return [];
  const lines = text.split('\n').filter(Boolean);
  return lines.map((line, index) => ({
    id: 'sonar_secret_detection',
    label: 'Sonar secret detection',
    source,
    line: index + 1,
    reason: redactText(line).slice(0, 240),
  }));
}

function sonarScanText(text) {
  const result = spawnSync(SONAR_COMMAND, ['analyze', 'secrets', '--stdin'], {
    input: text,
    stdio: 'pipe',
    encoding: 'utf8',
    maxBuffer: MAX_SCAN_BYTES * 2,
    timeout: 10000,
  });
  const combined = `${result.stdout || ''}\n${result.stderr || ''}`.trim();
  const findings = parseSonarOutput(combined, 'prompt');
  return {
    detected: findings.length > 0,
    provider: 'sonar',
    findings,
    raw: combined,
  };
}

function sonarScanFile(filePath) {
  const result = spawnSync(SONAR_COMMAND, ['analyze', 'secrets', '--file', filePath], {
    stdio: 'pipe',
    encoding: 'utf8',
    maxBuffer: MAX_SCAN_BYTES * 2,
    timeout: 10000,
  });
  const combined = `${result.stdout || ''}\n${result.stderr || ''}`.trim();
  const findings = parseSonarOutput(combined, 'file').map((finding) => ({
    ...finding,
    path: filePath,
  }));
  return {
    detected: findings.length > 0,
    provider: 'sonar',
    findings,
    raw: combined,
  };
}

function isCodePropertyAccessValue(rawMatch, nextChar) {
  const sepIdx = rawMatch.search(/[:=]/);
  if (sepIdx === -1) return false;
  const rhs = rawMatch.slice(sepIdx + 1).trim();
  const isQuoted = (rhs.startsWith('"') && rhs.endsWith('"')) || (rhs.startsWith("'") && rhs.endsWith("'"));
  if (isQuoted) return false;
  if (nextChar === '(' && /^[A-Za-z_$][A-Za-z0-9_$.]*$/.test(rhs)) return true;
  return /^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)+$/.test(rhs);
}

// An AWS ARN names a resource, it is not a credential: `arn:aws:secretsmanager:us-east-1:123:secret:prod/app-AbCd`
// reads as `secret:<long value>` to the heuristic. Only the generic heuristic skips it; a real key inside the same
// call is still caught by its own pattern.
// The ARN resource part allows only ARN characters (no = & ; ?), and the match must use `:` (`secret:<name>`), so
// `arn:…:token=<value>` or `?r=arn:…&password=<value>` is still flagged.
const ARN_TOKEN_RE = /(?:^|[\s"'=(,])arn:aws(?:-cn|-us-gov)?:[a-z0-9-]+:[a-z0-9-]*:\d{0,12}:[A-Za-z0-9/_.:+@-]*$/i;
const ARN_RESOURCE_MATCH_RE = /^[A-Za-z_-]+:[A-Za-z0-9/_.+@-]+$/;

// A value written as plain words that say it is a stand-in (`not-a-real-value`, `your-token-here`) is documentation,
// not a credential. It must be all lowercase letters joined by - _ . with no digit, and name a placeholder word.
// A random-looking or mixed-case value never qualifies, so a real secret is still flagged.
const PLACEHOLDER_STRONG = new Set(['example', 'placeholder', 'dummy', 'redacted', 'changeme']);
const PLACEHOLDER_WEAK = new Set(['fake', 'sample', 'your', 'not', 'here', 'real']);
function isPlaceholderValue(rawMatch) {
  const sepIdx = rawMatch.search(/[:=]/);
  if (sepIdx === -1) return false;
  const value = rawMatch.slice(sepIdx + 1).trim().replace(/^["']|["']$/g, '');
  if (!/^[a-z]+(?:[-_.][a-z]+)+$/.test(value)) return false;
  const words = value.split(/[-_.]/);
  return words.some((w) => PLACEHOLDER_STRONG.has(w)) || words.filter((w) => PLACEHOLDER_WEAK.has(w)).length >= 2;
}

// A value that is a code identifier is a name, not a credential (a service class next to the word token, a constant
// next to the word secret). SCREAMING_SNAKE needs three words, camelCase and PascalCase are not skipped (a passphrase can look like CorrectHorseBatteryStaple),
// all letters, so a random key (digits, short runs) is still flagged. Lowercase words joined by - or _ are not
// skipped: a passphrase looks exactly like that.
const IDENTIFIER_VALUE_RES = [
  /^[A-Z]{3,}(?:_[A-Z]{3,}){2,}$/,
];
function isIdentifierValue(rawMatch) {
  const sepIdx = rawMatch.search(/[:=]/);
  if (sepIdx === -1) return false;
  const value = rawMatch.slice(sepIdx + 1).trim().replace(/^["']|["']$/g, '');
  return IDENTIFIER_VALUE_RES.some((re) => re.test(value));
}

// A hierarchical secret-store path (AWS SSM Parameter Store, Secrets Manager, Vault) names where a secret lives rather
// than holding the secret itself (e.g. `/stage/psn/db-credentials`, `prod/admin/auth0-client-secret-v2`).
// Strict anti-bypass: lowercase segments only (rejects mixed-case base64/tokens), no `=` or `+`, at least 2 segments
// when rooted at `/` (or 3+ segments when relative), and no single unhyphenated alphanumeric blob of 20+ chars.
const SECRET_REF_URI_RE = /^(?:arn:aws(?:-cn|-us-gov)?:|ssm:\/\/|secretsmanager:\/\/|vault:\/\/|op:\/\/|gcp-sm:\/\/|azure-kv:\/\/)/i;
function isSecretReferencePath(rawMatch) {
  const sepIdx = rawMatch.search(/[:=]/);
  if (sepIdx === -1) return false;
  const value = rawMatch.slice(sepIdx + 1).trim().replace(/^["']|["']$/g, '');
  if (!value) return false;
  if (SECRET_REF_URI_RE.test(value)) return true;
  if (/[A-Z+=]/.test(value)) return false;
  const rooted = value.startsWith('/');
  const segments = (rooted ? value.slice(1) : value).split('/');
  if (segments.length < (rooted ? 2 : 3)) return false;
  return segments.every((seg) => /^[a-z0-9][a-z0-9._-]{0,63}$/.test(seg) && !/^[a-z0-9]{20,}$/.test(seg));
}

function shouldSkipGenericAssignment(patternId, rawMatch, nextChar, before = '') {
  if (patternId !== 'generic_assignment') return false;
  if (isIdentifierValue(rawMatch)) return true;
  const lowered = rawMatch.toLowerCase();
  if (lowered.includes('sk_test_') || lowered.includes('test_token')) return true;
  if (isPlaceholderValue(rawMatch)) return true;
  if (isSecretReferencePath(rawMatch)) return true;
  if (ARN_RESOURCE_MATCH_RE.test(rawMatch.replace(/["']$/, '')) && ARN_TOKEN_RE.test(before.slice(-200))) return true;
  return isCodePropertyAccessValue(rawMatch, nextChar);
}

function heuristicScanText(text, source = 'text') {
  const input = String(text || '');
  const findings = [];
  for (const pattern of SECRET_PATTERNS) {
    pattern.regex.lastIndex = 0;
    let match = pattern.regex.exec(input);
    while (match) {
      const nextChar = input[match.index + match[0].length] || '';
      if (!shouldSkipGenericAssignment(pattern.id, match[0], nextChar, input.slice(Math.max(0, match.index - 200), match.index))) {
        findings.push({
          id: pattern.id,
          label: pattern.label,
          source,
          line: computeLineNumber(input, match.index),
          reason: `${pattern.label} detected`,
        });
      }
      match = pattern.regex.exec(input);
    }
  }
  return {
    detected: findings.length > 0,
    provider: 'heuristic',
    findings: uniqueFindings(findings),
  };
}

// Committed env templates (.env.example and friends) hold placeholders. They are exempt only for a local read
// (classifySecretPath(path, { allowTemplateEnv: true })), never for an upload, pipe or transfer, and never
// when the template is a symlink or hard link (it could be the real .env under another name).
const TEMPLATE_ENV_FILE_RE = /(^|\/)\.env\.(?:example|sample|template|dist|defaults|tpl)$/i;
function isPlainTemplateEnvFile(filePath) {
  if (!TEMPLATE_ENV_FILE_RE.test(filePath)) return false;
  try {
    // Not a symlink and not a hard link (nlink 1): either could make the template another name for the real .env.
    const stat = fs.lstatSync(filePath);
    return !stat.isSymbolicLink() && stat.nlink === 1;
  } catch {
    return true; // a missing template has nothing to read
  }
}

function classifySecretPath(filePath, options = {}) {
  const normalized = String(filePath || '').trim();
  if (!normalized) return null;
  if (options.allowTemplateEnv && isPlainTemplateEnvFile(normalized)) return null;
  // Public keys are not secret material (id_ed25519.pub, id_rsa.pub, …).
  if (/\.pub$/i.test(normalized)) return null;
  for (const pattern of SECRET_FILE_PATTERNS) {
    if (pattern.regex.test(normalized)) {
      return {
        id: pattern.id,
        label: pattern.label,
        path: normalized,
        source: 'path',
        reason: `${pattern.label} access requested`,
      };
    }
  }
  return null;
}

function safeReadFile(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    if (stat.size > MAX_SCAN_BYTES) {
      return null;
    }
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function scanText(text, options = {}) {
  const provider = resolveProvider(options.provider);
  if (provider === 'off') {
    return { detected: false, provider: 'off', findings: [] };
  }
  if (provider === 'sonar') {
    try {
      const result = sonarScanText(text);
      if (result.detected) return result;
    } catch {
      // Fall back to heuristic detection.
    }
  }
  return heuristicScanText(text, options.source || 'text');
}

function scanFile(filePath, options = {}) {
  const pathFinding = options.includePathFinding === false ? null : classifySecretPath(filePath, { allowTemplateEnv: options.allowTemplateEnv === true });
  const provider = resolveProvider(options.provider);
  const findings = [];
  if (pathFinding) findings.push(pathFinding);

  const fileContent = safeReadFile(filePath);
  if (fileContent) {
    if (provider === 'sonar') {
      try {
        const result = sonarScanFile(filePath);
        if (result.detected) {
          findings.push(...result.findings);
        }
      } catch {
        const fallback = heuristicScanText(fileContent, 'file');
        findings.push(...fallback.findings.map((finding) => ({ ...finding, path: filePath })));
      }
    } else {
      const result = heuristicScanText(fileContent, 'file');
      findings.push(...result.findings.map((finding) => ({ ...finding, path: filePath })));
    }
  }

  return {
    detected: findings.length > 0,
    provider,
    findings: uniqueFindings(findings),
    fileHash: fileContent ? hashText(fileContent) : null,
  };
}

function flushToken(tokens, state) {
  if (!state.current) return;
  tokens.push(state.current);
  state.current = '';
}

function consumeTokenCharacter(state, tokens, char) {
  if (state.escaped) {
    state.current += char;
    state.escaped = false;
    return;
  }
  if (char === '\\' && state.quote !== "'") {
    state.escaped = true;
    return;
  }
  if (state.quote) {
    if (char === state.quote) state.quote = null;
    else state.current += char;
    return;
  }
  if (SHELL_QUOTES.has(char)) {
    state.quote = char;
    return;
  }
  if (/\s/.test(char)) {
    flushToken(tokens, state);
    return;
  }
  state.current += char;
}

function tokenizeCommand(command) {
  const tokens = [];
  const state = { current: '', quote: null, escaped: false };

  for (const char of String(command || '')) {
    consumeTokenCharacter(state, tokens, char);
  }
  if (state.escaped) state.current += '\\';
  flushToken(tokens, state);
  return tokens;
}

function looksLikePath(token) {
  if (!token) return false;
  if (token.startsWith('-')) return false;
  if (token.includes('://')) return false;
  return token.includes('/') || token.startsWith('.') || token.startsWith('~') || token.startsWith('..');
}

// `cat id_rsa` or `cat config.js` (no `./`) names a file in cwd just like `cat ./id_rsa`.
// Treat a bare operand as a path when it is a known secret filename or an existing file.
function looksLikeBareFileOperand(token, cwd) {
  if (!token || !/^[A-Za-z0-9_][A-Za-z0-9_.@+,-]*$/.test(token)) return false;
  if (classifySecretPath(token)) return true;
  try {
    return fs.statSync(path.join(cwd || process.cwd(), token)).isFile();
  } catch {
    return false;
  }
}

function resolvePathToken(token, cwd) {
  const normalized = String(token || '').trim();
  if (!normalized) return null;
  if (normalized.startsWith('~')) {
    return path.join(os.homedir(), normalized.slice(1));
  }
  if (path.isAbsolute(normalized)) return normalized;
  return path.join(cwd || process.cwd(), normalized);
}

function flushCommandSegment(segments, state) {
  const segment = state.current.trim();
  if (segment) segments.push(segment);
  state.current = '';
}

function consumeSegmentCharacter(state, segments, char) {
  if (state.escaped) {
    state.current += char;
    state.escaped = false;
    return;
  }
  if (char === '\\' && state.quote !== "'") {
    state.current += char;
    state.escaped = true;
    return;
  }
  if (state.quote) {
    state.current += char;
    if (char === state.quote) state.quote = null;
    return;
  }
  if (SHELL_QUOTES.has(char)) {
    state.quote = char;
    state.current += char;
    return;
  }
  if (SHELL_SEGMENT_SEPARATORS.has(char)) {
    flushCommandSegment(segments, state);
    return;
  }
  state.current += char;
}

function splitCommandSegments(command) {
  const segments = [];
  const state = { current: '', quote: null, escaped: false };

  for (const char of String(command || '')) {
    consumeSegmentCharacter(state, segments, char);
  }
  flushCommandSegment(segments, state);
  return segments;
}

function isShellAssignment(token) {
  return /^[A-Za-z_]\w*=/.test(String(token || ''));
}

function skipWrapperOptions(tokens, startIndex, wrapper) {
  let index = startIndex;
  const valueOptions = WRAPPER_OPTIONS_WITH_VALUE[wrapper] || new Set();

  while (index < tokens.length) {
    const token = String(tokens[index] || '');
    if (wrapper === 'env' && isShellAssignment(token)) {
      index += 1;
      continue;
    }
    if (token === '--') return index + 1;
    if (!token.startsWith('-')) return index;
    if (wrapper === 'command' && (token === '-v' || token === '-V')) return -1;

    const optionName = token.split('=', 1)[0];
    if (valueOptions.has(optionName) && !token.includes('=')) index += 2;
    else index += 1;
  }

  return index;
}

function findOutboundCommand(tokens) {
  let index = 0;
  while (isShellAssignment(tokens[index])) index += 1;

  while (index < tokens.length) {
    const wrapper = path.basename(String(tokens[index] || '')).toLowerCase();
    if (!OUTBOUND_COMMAND_WRAPPERS.has(wrapper)) break;
    index += 1;
    index = skipWrapperOptions(tokens, index, wrapper);
    if (index < 0) return null;
  }

  const command = path.basename(String(tokens[index] || '')).toLowerCase();
  return OUTBOUND_FILE_COMMANDS.has(command) ? { command, index } : null;
}

function stripCurlFormMetadata(fileReference) {
  return String(fileReference || '').split(';', 1)[0];
}

function curlDataFileReference(value, allowNamedReference = false) {
  const normalized = String(value || '');
  if (normalized.startsWith('@')) return normalized.slice(1);
  if (!allowNamedReference) return null;
  const markerIndex = normalized.indexOf('@');
  return markerIndex > 0 ? normalized.slice(markerIndex + 1) : null;
}

function curlFormFileReference(value) {
  const normalized = String(value || '');
  const marker = /(?:^|=)[@<](.+)$/.exec(normalized);
  return marker ? stripCurlFormMetadata(marker[1]) : null;
}

function addOutboundReference(references, fileReference, cwd, metadata) {
  const normalized = String(fileReference || '').trim();
  if (!normalized || normalized === '-') return;
  const resolvedPath = resolvePathToken(normalized, cwd);
  if (!resolvedPath) return;
  references.push({
    path: resolvedPath,
    ...metadata,
  });
}

function readOptionArgument(args, index, option) {
  const token = String(args[index] || '');
  if (token === option) {
    return { value: args[index + 1], consumesNext: true };
  }
  if (option.startsWith('--') && token.startsWith(`${option}=`)) {
    return { value: token.slice(option.length + 1), consumesNext: false };
  }
  if (option.length === 2 && token.startsWith(option) && token.length > 2) {
    return { value: token.slice(2), consumesNext: false };
  }
  return null;
}

function outboundOptionSpecs(command) {
  if (command === 'wget') {
    return [{
      options: WGET_POST_FILE_OPTIONS,
      fileReference: (value) => value,
    }];
  }
  return [
    {
      options: CURL_DATA_FILE_OPTIONS,
      fileReference: (value, option) => curlDataFileReference(value, option === '--data-urlencode'),
    },
    {
      options: CURL_FORM_FILE_OPTIONS,
      fileReference: curlFormFileReference,
    },
    {
      options: CURL_UPLOAD_FILE_OPTIONS,
      fileReference: (value) => value,
    },
  ];
}

function findOutboundOptionArgument(args, index, specs) {
  for (const spec of specs) {
    for (const option of spec.options) {
      const argument = readOptionArgument(args, index, option);
      if (argument) return { argument, fileReference: spec.fileReference, option };
    }
  }
  return null;
}

function extractCommandFileReferences(command, args, cwd, references) {
  const specs = outboundOptionSpecs(command);
  for (let index = 0; index < args.length; index += 1) {
    const match = findOutboundOptionArgument(args, index, specs);
    if (!match) continue;
    addOutboundReference(references, match.fileReference(match.argument.value, match.option), cwd, {
      command,
      option: match.option,
    });
    if (match.argument.consumesNext) index += 1;
  }
}

function extractOutboundFileReferences(command, cwd = process.cwd()) {
  // Only file-bearing client options enter this path. Endpoint-only egress
  // remains governed by the existing warn-level network gate.
  const references = [];
  for (const segment of splitCommandSegments(command)) {
    const tokens = tokenizeCommand(segment);
    const outboundCommand = findOutboundCommand(tokens);
    if (!outboundCommand) continue;
    const args = tokens.slice(outboundCommand.index + 1);
    extractCommandFileReferences(outboundCommand.command, args, cwd, references);
  }

  const seen = new Set();
  return references.filter((reference) => {
    if (seen.has(reference.path)) return false;
    seen.add(reference.path);
    return true;
  });
}

function normalizePathForPolicy(filePath) {
  return path.resolve(String(filePath || '').replace(/^~(?=\/|$)/, os.homedir()));
}

function isSafeSecretStoragePath(filePath) {
  if (!filePath) return false;
  const normalized = normalizePathForPolicy(filePath);
  const home = normalizePathForPolicy(os.homedir());
  return SAFE_SECRET_STORAGE_DIRS.some((dir) => {
    const allowedRoot = path.join(home, dir);
    return normalized === allowedRoot || normalized.startsWith(`${allowedRoot}${path.sep}`);
  });
}

function isSafeSecretStorageWrite(toolName, toolInput = {}, cwd = process.cwd()) {
  if (!EDIT_LIKE_TOOLS.has(toolName)) return false;
  const paths = getToolInputPaths(toolInput, cwd);
  return paths.length > 0 && paths.every((filePath) => isSafeSecretStoragePath(filePath));
}

// A look-alike match in the text of a command that only reads or edits local files (grep, sed, cat, an in-place sed
// substitution) warns like a local file read does. A redirect or heredoc can write a value anywhere, so it keeps the deny.
// Any output redirect writes somewhere: `>`, `>>`, `1>`, `&>`. Only descriptor duplication (`2>&1`) and a write to /dev/null
// are not. (A numbered redirect used to be skipped by a lookbehind, so `grep ... 1>public.txt` read as a local read.)
const REDIRECT_OR_HEREDOC_RE = /<<|>|&>/;
function hasWritingRedirect(command) {
  const cleaned = String(command || '').replace(/\d*>&-?\d*/g, ' ').replace(/\d*>>?\s*\/dev\/null/g, ' ');
  return REDIRECT_OR_HEREDOC_RE.test(cleaned);
}
function commandTextFindings(inlineScan, command = '') {
  const local = Boolean(command) && !hasWritingRedirect(command) && commandStaysLocal(command);
  return inlineScan.findings.map((finding) => {
    const tagged = { ...finding, reason: `${finding.label} found in command text` };
    return local ? markLocalReadHeuristic(tagged) : tagged;
  });
}

function scanCommandReadFiles(command, cwd, provider) {
  const tokens = tokenizeCommand(command);
  const verb = String(tokens[0] || '').toLowerCase();
  if (!BASH_SECRET_READ_PREFIXES.includes(verb)) return [];

  const findings = [];
  for (const rawToken of tokens.slice(1)) {
    // `cat $(echo f)` tokenizes as `$(echo` + `f)`: drop substitution brackets so the file is still scanned.
    const token = String(rawToken).replace(/^(?:\$\(|<\(|`)+/, '').replace(/[)`]+$/, '');
    if (!looksLikePath(token) && !looksLikeBareFileOperand(token, cwd)) continue;
    const resolved = resolvePathToken(token, cwd);
    const local = commandStaysLocal(command);
    const fileScan = scanFile(resolved, { provider, allowTemplateEnv: local });
    if (!fileScan.detected) continue;
    findings.push(...fileScan.findings.map((finding) => {
      const tagged = { ...finding, source: 'command_file' };
      return local ? markLocalReadHeuristic(tagged) : tagged;
    }));
  }
  return findings;
}

function scanOutboundCommandFiles(command, cwd, provider) {
  const findings = [];
  const fileHashes = [];
  for (const reference of extractOutboundFileReferences(command, cwd)) {
    // Path findings count: curl --data-binary @.env must deny even when the
    // file is missing or empty. Content findings still apply when present.
    const fileScan = scanFile(reference.path, {
      provider,
      includePathFinding: true,
    });
    if (!fileScan.detected) continue;
    findings.push(...fileScan.findings.map((finding) => ({
      ...finding,
      source: 'outbound_file',
      reason: finding.reason
        || `${finding.label} found in file referenced by ${reference.command} ${reference.option}`,
    })));
    if (fileScan.fileHash) fileHashes.push(fileScan.fileHash);
  }
  return { findings, fileHashes };
}

function classifySecretPathToken(token) {
  const raw = String(token || '').trim().replace(/^["']|["']$/g, '');
  if (!raw || raw === '-') return null;
  // Strip curl @file / form field=@file / <file prefixes.
  let candidate = raw;
  if (candidate.startsWith('@')) candidate = candidate.slice(1);
  const formAt = candidate.indexOf('=@');
  if (formAt > 0) candidate = candidate.slice(formAt + 2);
  const formLt = candidate.indexOf('=<');
  if (formLt > 0) candidate = candidate.slice(formLt + 2);
  candidate = candidate.split(';', 1)[0];
  // Drop remote scp host:path → keep local path side when present.
  if (/^[A-Za-z0-9._-]+@[^:]+:/.test(candidate)) return null;
  return classifySecretPath(candidate) || classifySecretPath(path.basename(candidate));
}

function segmentHasNetworkExfil(segment) {
  const tokens = tokenizeCommand(segment);
  for (const token of tokens) {
    const verb = path.basename(String(token || '')).toLowerCase();
    if (NETWORK_EXFIL_COMMANDS.has(verb)) return verb;
  }
  return null;
}

function segmentSecretPathFindings(segment, cwd) {
  const findings = [];
  const tokens = tokenizeCommand(segment);
  for (const token of tokens) {
    const pathFinding = classifySecretPathToken(token);
    if (!pathFinding) continue;
    const resolved = resolvePathToken(
      String(token).replace(/^@/, '').split('=@').pop().split('=<').pop().split(';', 1)[0],
      cwd
    );
    findings.push({
      ...pathFinding,
      path: resolved || pathFinding.path,
      source: 'exfil_path',
      reason: `${pathFinding.label} referenced in potential exfiltration command`,
    });
  }
  return findings;
}

function detectCommandSubstitutionExfil(command, cwd) {
  // $(cat .env), $(base64 .env), `cat .env`, <(cat .env) — secret not literal in curl argv.
  const findings = [];
  const patterns = [
    /\$\(\s*([a-z0-9._+-]+)\s+([^\s)][^)]*)\)/gi,
    /`\s*([a-z0-9._+-]+)\s+([^\s`][^`]*)`/gi,
    /<\(\s*([a-z0-9._+-]+)\s+([^\s)][^)]*)\)/gi,
  ];
  for (const pattern of patterns) {
    pattern.lastIndex = 0;
    let match = pattern.exec(command);
    while (match) {
      const verb = path.basename(String(match[1] || '')).toLowerCase();
      if (!SECRET_FILE_READ_COMMANDS.has(verb)) {
        match = pattern.exec(command);
        continue;
      }
      const args = tokenizeCommand(match[2] || '');
      for (const arg of args) {
        const pathFinding = classifySecretPathToken(arg);
        if (!pathFinding) continue;
        findings.push({
          ...pathFinding,
          source: 'command_substitution',
          reason: `${pathFinding.label} read via command substitution (${verb}) for possible exfiltration`,
        });
      }
      match = pattern.exec(command);
    }
  }
  // Only treat as exfil when a real network/transfer sink is present.
  // Do not treat a URL mentioned in documentation text as a sink.
  if (findings.length === 0) return [];
  const hasNetwork = Boolean(segmentHasNetworkExfil(command))
    || /\/dev\/tcp\//i.test(command);
  if (!hasNetwork) return [];
  return findings;
}

function detectPipelineExfil(command, cwd) {
  // cat .env | nc … ; base64 .env | curl … ; echo $API_KEY | curl …
  const findings = [];
  const segments = String(command || '').split(/(?<!\|)\|(?!\|)/);
  if (segments.length < 2) return findings;

  for (let i = 0; i < segments.length - 1; i += 1) {
    const left = segments[i];
    const right = segments.slice(i + 1).join('|');
    const networkVerb = segmentHasNetworkExfil(right);
    if (!networkVerb) continue;

    const pathFindings = segmentSecretPathFindings(left, cwd);
    for (const finding of pathFindings) {
      findings.push({
        ...finding,
        source: 'pipeline_exfil',
        reason: `${finding.label} piped into ${networkVerb}`,
      });
    }

    if (hasSecretEnvVarRef(left) || hasSecretEnvVarRef(right)) {
      findings.push({
        id: 'secret_env_exfil',
        label: 'Secret environment variable',
        source: 'pipeline_exfil',
        reason: `Secret-bearing environment variable piped into ${networkVerb}`,
      });
    }
  }
  return findings;
}

function resolveTransferLocalSide(token) {
  const str = String(token);
  if (str.includes(':') && !str.startsWith('/')) {
    return str.split(':').slice(1).join(':');
  }
  return token;
}

function collectTransferTokenFindings(tokens, verb, findings) {
  for (const token of tokens) {
    if (String(token).startsWith('-')) continue;
    const localSide = resolveTransferLocalSide(token);
    const pathFinding = classifySecretPathToken(localSide) || classifySecretPathToken(token);
    if (!pathFinding) continue;
    findings.push({
      ...pathFinding,
      source: 'transfer_exfil',
      reason: `${pathFinding.label} referenced by ${verb} transfer`,
    });
  }
}

function detectScpRsyncExfil(command) {
  const findings = [];
  for (const segment of splitCommandSegments(command)) {
    const tokens = tokenizeCommand(segment);
    if (!tokens.length) continue;
    let index = 0;
    while (isShellAssignment(tokens[index])) index += 1;
    const verb = path.basename(String(tokens[index] || '')).toLowerCase();
    if (verb === 'scp' || verb === 'rsync' || verb === 'sftp') {
      collectTransferTokenFindings(tokens.slice(index + 1), verb, findings);
    }
  }
  return findings;
}

// Authenticated read: the secret env var is only the credential for the request
// (curl -H "Authorization: Bearer $TOKEN" https://db.example/rest/v1/orders),
// never its body, URL or upload. That is how a database REST or SQL-over-HTTP API is
// read, so it is reported as an advisory finding (warn) instead of exfiltration (deny).
// A secret in the body, URL or another header, an @file body, a form or upload,
// PUT/PATCH/DELETE, command substitution or /dev/tcp keeps the hard deny.
const AUTH_HEADER_RE = /^\s*(?:authorization|proxy-authorization|apikey|api-key|x-api-key|x-auth-token|private-token|x-supabase-key)\s*:/i;
const CURL_AUTH_VALUE_FLAGS = new Set(['-u', '--user', '--oauth2-bearer']);
const CURL_HEADER_FLAGS = new Set(['-H', '--header']);
// A literal query body (--data '{"sql":"select 1"}') is how SQL-over-HTTP APIs read;
// it stays a read as long as it carries no secret and no @file. Forms and uploads never do.
const CURL_DATA_FLAGS = new Set(['-d', '--data', '--data-raw', '--data-ascii', '--data-binary', '--data-urlencode', '--json']);
const CURL_UPLOAD_FLAG_RE = /^(?:-F|--form(?:-string)?|-T|--upload-file)$|^--(?:form|form-string|upload-file)=|^-[a-zA-Z]*[FT]/;
const CURL_METHOD_FLAGS = new Set(['-X', '--request']);
const QUERY_METHODS = new Set(['GET', 'HEAD', 'OPTIONS', 'POST']);
const WGET_BODY_FLAG_RE = /^--(?:post-data|post-file|body-data|body-file)(?:=|$)/i;
const WGET_AUTH_FLAG_RE = /^--(?:header|http-password|http-user|password|user)=/i;

function segmentNetworkVerbIndex(tokens) {
  let index = 0;
  while (isShellAssignment(tokens[index])) index += 1;
  while (OUTBOUND_COMMAND_WRAPPERS.has(path.basename(String(tokens[index] || '')).toLowerCase())) index += 1;
  return index;
}

function isLiteralQueryBody(value, flag = '') {
  const body = String(value || '');
  if (body.startsWith('@')) return false;
  // --data-urlencode name@file uploads that file (curl --manual); only name=content is literal.
  if (/^--data-urlencode/.test(flag) && /^[^=]*@/.test(body)) return false;
  return !hasSecretEnvVarRef(body) && !/\$\{?[A-Za-z_]/.test(body);
}

function curlSegmentIsAuthenticatedRead(tokens) {
  for (let i = 1; i < tokens.length; i += 1) {
    const token = String(tokens[i]);
    const next = tokens[i + 1] === undefined ? '' : String(tokens[i + 1]);
    // A config file (-K/--config) can carry any option, so the request cannot be validated.
    if (token === '-K' || token === '--config' || /^--config=/.test(token) || /^-[a-zA-Z]*K/.test(token)) return false;
    if (CURL_HEADER_FLAGS.has(token)) {
      if (hasSecretEnvVarRef(next) && !AUTH_HEADER_RE.test(next)) return false;
      i += 1;
      continue;
    }
    if (CURL_AUTH_VALUE_FLAGS.has(token)) { i += 1; continue; }
    if (CURL_METHOD_FLAGS.has(token)) {
      if (!QUERY_METHODS.has(next.toUpperCase())) return false;
      i += 1;
      continue;
    }
    if (/^--(?:header|user|oauth2-bearer)=/.test(token)) {
      const value = token.slice(token.indexOf('=') + 1);
      if (token.startsWith('--header=') && hasSecretEnvVarRef(value) && !AUTH_HEADER_RE.test(value)) return false;
      continue;
    }
    if (/^--request=/.test(token) && !QUERY_METHODS.has(token.split('=')[1].toUpperCase())) return false;
    if (CURL_DATA_FLAGS.has(token)) {
      if (!isLiteralQueryBody(next, token)) return false;
      i += 1;
      continue;
    }
    if (/^--(?:data(?:-[a-z]+)?|json)=/.test(token)) {
      if (!isLiteralQueryBody(token.slice(token.indexOf('=') + 1), token)) return false;
      continue;
    }
    if (/^-[a-zA-Z]*d/.test(token) && !token.startsWith('--')) return false; // attached -d'…' / -sd
    if (CURL_UPLOAD_FLAG_RE.test(token)) return false;
    if (hasSecretEnvVarRef(token)) return false; // secret in URL or another argument
  }
  return true;
}

function wgetSegmentIsAuthenticatedRead(tokens) {
  for (let i = 1; i < tokens.length; i += 1) {
    const token = String(tokens[i]);
    if (WGET_BODY_FLAG_RE.test(token) || /^--method=(?!(?:GET|HEAD)$)/i.test(token)) return false;
    if (token === '--method') {
      if (!/^(?:GET|HEAD)$/i.test(String(tokens[i + 1] || ''))) return false;
      i += 1;
      continue;
    }
    if (WGET_AUTH_FLAG_RE.test(token)) {
      const value = token.slice(token.indexOf('=') + 1);
      if (/^--header=/i.test(token) && hasSecretEnvVarRef(value) && !AUTH_HEADER_RE.test(value)) return false;
      continue;
    }
    if (hasSecretEnvVarRef(token)) return false;
  }
  return true;
}

// curl reads a default config (.curlrc) unless -q/--disable is its first argument. That file
// can add a body, upload or another config, so a default config with any such option voids
// the exception. A config that cannot be read counts as unsafe.
const CURLRC_UNSAFE_OPTION_RE = /^\s*-{0,2}(?:d|F|T|K|X|data[\w-]*|form[\w-]*|json|upload-file|config|request|post\d*)\b/m;

function curlDefaultConfigUnsafe(tokens, env = process.env) {
  const first = String(tokens[1] || '');
  if (first === '-q' || first === '--disable') return false;
  const home = env.HOME || os.homedir();
  // curl's lookup: $CURL_HOME, $XDG_CONFIG_HOME, $HOME, $HOME/.config, and %APPDATA% on Windows.
  const dirs = [env.CURL_HOME, env.XDG_CONFIG_HOME, home, home && path.join(home, '.config'), env.APPDATA].filter(Boolean);
  const candidates = [];
  for (const dir of dirs) {
    candidates.push(path.join(dir, '.curlrc'));
    candidates.push(path.join(dir, 'curlrc'));
  }
  for (const file of candidates) {
    let text;
    try {
      if (!fs.existsSync(file)) continue;
      text = fs.readFileSync(file, 'utf8');
    } catch {
      return true;
    }
    if (CURLRC_UNSAFE_OPTION_RE.test(text)) return true;
  }
  return false;
}

// wget reads $WGETRC, ~/.wgetrc and /etc/wgetrc unless --no-config is given; one that sets a
// body, a post file or a method voids the exception, as for curl.
const WGETRC_UNSAFE_OPTION_RE = /^\s*(?:post_data|post_file|body_data|body_file|method)\s*=/im;

function wgetDefaultConfigUnsafe(tokens, env = process.env) {
  if (tokens.some((token) => token === '--no-config')) return false;
  const candidates = [env.WGETRC, path.join(env.HOME || os.homedir(), '.wgetrc'), '/etc/wgetrc'].filter(Boolean);
  for (const file of candidates) {
    let text;
    try {
      if (!fs.existsSync(file)) continue;
      text = fs.readFileSync(file, 'utf8');
    } catch {
      return true;
    }
    if (WGETRC_UNSAFE_OPTION_RE.test(text)) return true;
  }
  return false;
}

// The command itself can point curl/wget at another config directory or file
// (`CURL_HOME=/tmp/x curl …`, `export "HOME=…"`, `export C'URL'_HOME=…`, `read -r WGETRC`). The
// gate cannot see that file from its own environment, so the exception is void when:
// - after removing quotes and backslashes, the command names one of these variables
//   (reading `$HOME`/`${HOME}` is fine; naming HOME is not), or
// - it uses a builtin that can set a variable whose name is computed or hidden
//   (export, declare, read, eval, source, printf -v, …).
const CONFIG_LOCATION_NAME_RE = /(?:CURL_HOME|XDG_CONFIG_HOME|WGETRC|SYSTEM_WGETRC)|(?<![$\w{])HOME(?!\w)/;
const VARIABLE_SETTING_BUILTIN_RE = /(?:^|[\s;&|(])(?:export|declare|typeset|local|readonly|read|eval|source|mapfile|readarray|let|printf\s+-v|set\s+-a)(?=\s|$)|(?:^|[;&|(]\s*)\.(?=\s)/;

function setsConfigLocation(text) {
  const bare = text.replace(/['"\\]/g, '');
  return CONFIG_LOCATION_NAME_RE.test(bare) || VARIABLE_SETTING_BUILTIN_RE.test(bare);
}

function isAuthenticatedReadCommand(command) {
  const text = String(command || '');
  if (/\/dev\/tcp\//i.test(text) || /\$\(|`|<\(/.test(text)) return false;
  if (setsConfigLocation(text)) return false;
  // printenv/env reads a secret without a $ reference; never part of a plain read.
  if (/\b(?:printenv|env)\s+[A-Za-z_]/.test(text)) return false;
  // Every segment that names a secret variable must be a read-only curl/wget whose
  // only use of the secret is as the request's credential, and no other segment may
  // reach the network (that would be a second, unvalidated outbound request).
  let sawAuthRead = false;
  for (const segment of splitCommandSegments(text)) {
    const tokens = tokenizeCommand(segment);
    if (!hasSecretEnvVarRef(segment)) {
      if (segmentHasNetworkExfil(segment)) return false;
      continue;
    }
    const index = segmentNetworkVerbIndex(tokens);
    if (tokens.slice(0, index).some((token) => isShellAssignment(token) && hasSecretEnvVarRef(token))) return false;
    const verb = path.basename(String(tokens[index] || '')).toLowerCase();
    const rest = tokens.slice(index);
    if (verb === 'curl' && curlSegmentIsAuthenticatedRead(rest) && !curlDefaultConfigUnsafe(rest)) { sawAuthRead = true; continue; }
    if (verb === 'wget' && wgetSegmentIsAuthenticatedRead(rest) && !wgetDefaultConfigUnsafe(rest)) { sawAuthRead = true; continue; }
    return false;
  }
  return sawAuthRead;
}

function detectEnvVarNetworkExfil(command) {
  // echo $API_KEY | curl  OR  curl -d "$OPENAI_API_KEY" https://…
  // printenv API_KEY | curl
  // Require a parsed network/transfer verb or /dev/tcp — a URL in docs text alone
  // must not hard-deny (e.g. printf 'Set $OPENAI_API_KEY then visit https://…').
  const text = String(command || '');
  const hasEnvRef = hasSecretEnvVarRef(text)
    || /\bprintenv\s+(?:API[_-]?KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY|AWS_SECRET_ACCESS_KEY|GITHUB_TOKEN|GH_TOKEN|STRIPE_SECRET_KEY|NPM_TOKEN|ACCESS_TOKEN|CLIENT_SECRET)\b/i.test(text)
    || /\benv\s+(?:API[_-]?KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY|AWS_SECRET_ACCESS_KEY|GITHUB_TOKEN)\b/i.test(text);
  if (!hasEnvRef) return [];
  const networkVerb = segmentHasNetworkExfil(command);
  if (!networkVerb && !/\/dev\/tcp\//i.test(command)) {
    return [];
  }
  if (isAuthenticatedReadCommand(text)) {
    return [{
      id: 'secret_env_auth_read',
      label: 'Secret environment variable used as a request credential',
      source: 'env_auth_read',
      advisory: true,
      reason: `Secret-bearing environment variable sent only as the ${networkVerb} request credential (not in the body, URL or an upload)`,
    }];
  }
  return [{
    id: 'secret_env_exfil',
    label: 'Secret environment variable',
    source: 'env_exfil',
    reason: `Secret-bearing environment variable used with network tool (${networkVerb || '/dev/tcp'})`,
  }];
}

function detectRedirectExfil(command, cwd) {
  // curl … < .env   |   nc host port < ~/.aws/credentials   |   … > /dev/tcp/host/port
  const findings = [];
  const text = String(command || '');
  const hasNetwork = Boolean(segmentHasNetworkExfil(text))
    || /https?:\/\//i.test(text)
    || /\/dev\/tcp\//i.test(text);
  if (!hasNetwork) return findings;

  // stdin redirect from a secret path
  const redirectRe = /(?<=^|[\s;|&0-9])<\s*([^\s;|&><]+)/g;
  let match = redirectRe.exec(text);
  while (match) {
    const pathFinding = classifySecretPathToken(match[1]);
    if (pathFinding) {
      findings.push({
        ...pathFinding,
        source: 'redirect_exfil',
        reason: `${pathFinding.label} redirected into a network-bound command`,
      });
    }
    match = redirectRe.exec(text);
  }
  // Bash /dev/tcp with secret path anywhere in the same command
  if (/\/dev\/tcp\//i.test(text)) {
    const tokens = tokenizeCommand(text.replace(/[<>]/g, ' '));
    for (const token of tokens) {
      const pathFinding = classifySecretPathToken(token);
      if (!pathFinding) continue;
      findings.push({
        ...pathFinding,
        source: 'dev_tcp_exfil',
        reason: `${pathFinding.label} used with /dev/tcp network redirect`,
      });
    }
  }

  // dd if=.env | curl / nc
  const ddMatch = /\bdd\b[\s\S]*?\bif=([^\s]+)/i.exec(text);
  if (ddMatch) {
    const pathFinding = classifySecretPathToken(ddMatch[1]);
    if (pathFinding && (Boolean(segmentHasNetworkExfil(text)) || /\|/.test(text) || /\/dev\/tcp\//i.test(text))) {
      findings.push({
        ...pathFinding,
        source: 'dd_exfil',
        reason: `${pathFinding.label} read via dd if= toward network`,
      });
    }
  }

  return findings;
}

function detectCloudCliExfil(command, cwd) {
  // aws s3 cp .env s3://bucket/  |  gsutil cp .env gs://  |  rclone copy .env remote:
  // az storage blob upload --file .env
  const findings = [];
  const text = String(command || '');
  const tokens = tokenizeCommand(text);
  if (!tokens.length) return findings;

  let index = 0;
  while (isShellAssignment(tokens[index])) index += 1;
  const root = path.basename(String(tokens[index] || '')).toLowerCase();

  const isCloud = root === 'aws' || root === 'gsutil' || root === 'gcloud'
    || root === 'az' || root === 'rclone';
  if (!isCloud) return findings;

  // Require an upload-ish subcommand somewhere in the argv.
  const hasUploadVerb = tokens.some((t) => CLOUD_UPLOAD_VERBS.has(String(t).toLowerCase()))
    || /\bblob\s+upload\b/i.test(text)
    || /\bstorage\s+cp\b/i.test(text);
  if (!hasUploadVerb) return findings;

  // Remote destination markers
  const hasRemote = tokens.some((t) => /^(?:s3|gs|gcs|az|azure|oss):\/\//i.test(t) || /^[A-Za-z0-9_-]+:/.test(t) && !t.startsWith('/') && t.includes(':'))
    || /--account-name|--container|--bucket/i.test(text);
  if (!hasRemote && root !== 'rclone') {
    // Still flag if a secret path is an explicit --file argument for az upload
  }

  for (const token of tokens) {
    if (String(token).startsWith('-') && !String(token).includes('=@') && !String(token).includes('/')) {
      // --file=.env or --file .env handled via next token / equals form below
    }
    const stripped = String(token).replace(/^--?[A-Za-z0-9_-]+=/, '');
    const pathFinding = classifySecretPathToken(stripped) || classifySecretPathToken(token);
    if (!pathFinding) continue;
    findings.push({
      ...pathFinding,
      source: 'cloud_cli_exfil',
      reason: `${pathFinding.label} referenced by cloud upload CLI (${root})`,
    });
  }

  // az storage blob upload --file .env
  const fileFlag = /(?:--file|-f)\s+([^\s]+)/i.exec(text);
  if (fileFlag) {
    const pathFinding = classifySecretPathToken(fileFlag[1]);
    if (pathFinding) {
      findings.push({
        ...pathFinding,
        source: 'cloud_cli_exfil',
        reason: `${pathFinding.label} passed to ${root} --file upload`,
      });
    }
  }

  return findings;
}

function detectArchivePipeExfil(command, cwd) {
  // tar czf - .env | curl  |  zip - .env | nc  |  tar -c .ssh | …
  const findings = [];
  const text = String(command || '');
  if (!/\|/.test(text) && !segmentHasNetworkExfil(text) && !/https?:\/\//i.test(text)) {
    return findings;
  }
  const segments = text.split(/(?<!\|)\|(?!\|)/);
  const left = segments[0] || text;
  const archiveVerb = path.basename(String(tokenizeCommand(left)[0] || '')).toLowerCase();
  if (!['tar', 'zip', 'gzip', 'pigz', '7z', 'rar'].includes(archiveVerb)) {
    // Also: tar … without being first if wrappers — skip for now
    if (!/\b(?:tar|zip)\b/i.test(left)) return findings;
  }
  const right = segments.slice(1).join('|') || text;
  const networkVerb = segmentHasNetworkExfil(right) || segmentHasNetworkExfil(text);
  if (!networkVerb && !/https?:\/\//i.test(text)) return findings;

  for (const token of tokenizeCommand(left)) {
    const pathFinding = classifySecretPathToken(token);
    if (!pathFinding) continue;
    findings.push({
      ...pathFinding,
      source: 'archive_exfil',
      reason: `${pathFinding.label} archived/streamed toward network (${networkVerb || 'url'})`,
    });
  }
  // bare `.ssh` / `.aws` directories in tar
  if (/(?:^|\s)(?:\.ssh|\.aws|\.gnupg|\.kube)(?:\s|$)/.test(left)) {
    findings.push({
      id: 'secret_dir_archive',
      label: 'Secret credential directory',
      source: 'archive_exfil',
      reason: 'Credential directory streamed toward network',
    });
  }
  return findings;
}

// Claude's review (1 Dec 2026): interpreter_exfil was the most frequent block (37 in two days), mostly on
// `python3 -` / `node -e` work on local files. It now needs all three: inline interpreter code, a named secret
// (a credential file or a secret-named variable, not any os.environ/process.env read), and a call to a
// non-local host. Local scripts, localhost calls and plain environment reads pass.
const INTERPRETER_INLINE_RE = /(?:^|[\s;&|(])(?:\S*\/)?(python3?|node|nodejs|php|ruby|perl)(?:\s+-[A-Za-z]+)*\s+(?:-c|-e|--eval|-|-r(?=\s*['"]))(?=\s|$|['"])/i;
const INTERPRETER_SECRET_PATH_RE = /(?:^|[\s'"(\/=])\.env(?:\.[a-z0-9_-]+)?(?=['"\s)]|$)|\.aws\/credentials|\.ssh\/id_|\.netrc|\.npmrc|\.pypirc|application_default_credentials|credentials\.json/i;
const INTERPRETER_SECRET_ENV_RE = /\b[A-Z0-9_]*(?:API_KEY|SECRET(?:_ACCESS)?_KEY|SECRET|TOKEN|PASSWORD|PRIVATE_KEY)\b/;
const INTERPRETER_NETWORK_RE = /https?:\/\/(?!(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?:[:/]|$))[^\s'"]+|\b(?:requests\.(?:get|post|put|patch)|urllib\.request|urlopen|httpx\.|aiohttp|socket\.connect|http\.request|https\.request)\b|\bfetch\(\s*['"`]https?:\/\/(?!localhost|127\.0\.0\.1)/i;
// What counts as "can send the secret out" is decided per language, because the same characters mean different things:
// a backtick runs a command in Ruby, Perl and PHP but is a plain string in Python and JavaScript. Written text that only
// mentions a library or a command (a script or doc the snippet writes) must not count; a call must.
// Direct network calls made inside the interpreter itself:
// Library names the scanner has always treated as a call, in every language; the per-language forms below add to them.
const INTERPRETER_DIRECT_NETWORK_BASE_RE = /\b(?:requests\.|urllib|urlopen|httpx\.|aiohttp|socket\.|http\.request|https\.request|fetch\(|axios|got\()/i;
const INTERPRETER_DIRECT_NETWORK_BY_LANG = {
  python: /\b(?:requests\.\w+|httpx\.\w+|urllib\.request\.\w+|urlopen|aiohttp\.\w+|socket\.\w+|http\.client\.\w+|wget\.download|pycurl\.Curl|Curl)\s*\(|(?:^|[;\n])[ \t]*(?:from[ \t]+pycurl[ \t]+import\b|import[ \t]+[^;\n]*\bpycurl\b)/im,
  node: /\b(?:fetch|axios(?:\.\w+)?|got(?:\.\w+)?|https?\.(?:request|get)|require\(\s*["']https?["']\s*\)\.(?:request|get)|net\.(?:connect|createConnection)|tls\.connect)\s*\(/i,
  ruby: /\b(?:Net::HTTP|Curl::|HTTParty|Faraday|RestClient|TCPSocket\.(?:new|open))\b|\bURI\.open\b|\bopen-uri\b/,
  perl: /\b(?:LWP::|HTTP::Tiny|IO::Socket|Net::[A-Z]\w+)/,
  php: /\b(?:curl_init|curl_exec|fsockopen|stream_socket_client)\s*\(|\bfile_get_contents\s*\(\s*["']https?:/i,
};
// Ways the interpreter starts another program (the program being curl or wget, checked separately):
const INTERPRETER_RUNS_PROCESS_BY_LANG = {
  python: /\b(?:os\.(?:system|popen|exec\w*|spawn\w*|posix_spawn\w*)|create_subprocess_(?:exec|shell)|pty\.spawn)\s*\(|\bsubprocess\b|\bPopen\b|(?:^|[;\n])[ \t]*from[ \t]+(?:os|pty|asyncio)[ \t]+import\b[^;\n]*\b(?:system|popen|exec\w*|spawn\w*|posix_spawn\w*|create_subprocess_(?:exec|shell))\b/m,
  node: /\bchild_process\b|\b(?:exec(?:Sync|File|FileSync)?|spawn(?:Sync)?|fork)\s*\(/,
  ruby: /\b(?:system|exec|spawn)\b\s*[("'`%]|\bOpen3\b|\bIO\.popen\b|\bKernel\.(?:system|exec|spawn)\b|\bPTY\.spawn\b|%x[{(\[]|`[^`\n]*\b(?:curl|wget)\b[^`\n]*`|\bopen\s*\(?[^;\n]*["']\|/,
  perl: /\b(?:system|exec)\b\s*[("'`]|\bqx\s*[{(\[<\/|!]|`[^`\n]*\b(?:curl|wget)\b[^`\n]*`|\bopen\b[^;\n]*(?:["']\|-?["']|["']\s*\|\s*(?:curl|wget)\b|\b(?:curl|wget)\b[^"'\n]*\|\s*["'])/,
  php: /\b(?:system|exec|shell_exec|passthru|proc_open|popen)\s*\(|`[^`\n]*\b(?:curl|wget)\b[^`\n]*`/,
};
function interpreterFamily(name) {
  const n = String(name || '').toLowerCase();
  if (n.startsWith('python')) return 'python';
  if (n === 'node' || n === 'nodejs') return 'node';
  return n;
}
function interpreterCallsNetwork(code, lang) {
  const direct = INTERPRETER_DIRECT_NETWORK_BY_LANG[lang];
  const process = INTERPRETER_RUNS_PROCESS_BY_LANG[lang];
  // An unrecognised interpreter keeps every rule (stricter, never weaker).
  const directHit = INTERPRETER_DIRECT_NETWORK_BASE_RE.test(code) || (direct ? direct.test(code) : Object.values(INTERPRETER_DIRECT_NETWORK_BY_LANG).some((re) => re.test(code)));
  if (directHit) return true;
  // A `curl` or `wget` only counts when the code can run it, not when it is text the snippet writes.
  if (!/\b(?:curl|wget)\b/i.test(code)) return false;
  return process ? process.test(code) : Object.values(INTERPRETER_RUNS_PROCESS_BY_LANG).some((re) => re.test(code));
}
// One network call whose whole first argument is a written-out loopback address.
const LOOPBACK_CALL_RE = /\b(?:requests\.(?:get|post|put|patch|delete|head|options)|(?:urllib\.request\.)?(?:urlopen|Request)|httpx\.(?:get|post|put|patch|delete|head|options)|fetch)\(\s*\\?(["'`])https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d{1,5})?(?:[/?][^"'`\\]*)?\\?\1\s*(?=[,)])/g;
const LOOPBACK_REQUEST_OPEN_RE = /\b(?:urllib\.request\.)?urlopen\(\s*LOOPBACK\b/g;
const PLAIN_IMPORT_RE = /\bimport\s+[\w.]+(?:\s*,\s*[\w.]+)*\s*(?=[;\n]|\\n|$)/g;
// `from urllib.request import Request, urlopen`, unaliased: both names stay visible to the checks around this one.
const URLLIB_FROM_IMPORT_RE = /\bfrom\s+urllib\.request\s+import\s+(?:Request|urlopen)(?:\s*,\s*(?:Request|urlopen))*\s*(?=[;\n]|\\n|$)/g;
// Anything left that can reach a network, start a program or hide a call.
const OTHER_REACH_RE = /https?:\/\/|\b(?:requests|urllib|urlopen|httpx|aiohttp|https?|socket|net|tls|dgram|fetch|axios|got|curl|wget|smtplib|ftplib|\w*Connection|Session|WebSocket|XMLHttpRequest|subprocess|child_process|system|popen|spawn\w*|exec\w*|eval|getattr|compile|require|import|__import__|globals)\b/i;

// True when the snippet's only way out is calls to written-out loopback addresses. Everything else is not local.
function isStrictlyLocalhostInterpreterCall(code) {
  const rest = code.replace(LOOPBACK_CALL_RE, 'LOOPBACK').replace(LOOPBACK_REQUEST_OPEN_RE, 'LOOPBACK').replace(URLLIB_FROM_IMPORT_RE, '').replace(PLAIN_IMPORT_RE, '');
  return rest.includes('LOOPBACK') && !OTHER_REACH_RE.test(rest);
}

// Extract every inline interpreter body (`python3 -c '...'`, `node -e "..."`, `python3 - <<'EOF'\n...\nEOF`).
// Field report, 8 Dec 2026: `env -u NAME` + a separate curl on the same line as an unrelated node script was
// misread as exfiltration. Field report, 17 Dec 2026: a benign `python3 - <<'EOF' ... EOF` heredoc followed by
// `~/.local/bin/with-secrets JIRA_EMAIL JIRA_API_TOKEN -- sh -c 'curl ...'` was misread because `inlineInterpreterCode`
// returned the entire rest of the command past the closing `EOF` delimiter.
function extractInlineInterpreterBlocks(text) {
  const blocks = [];
  const re = new RegExp(INTERPRETER_INLINE_RE.source, 'gi');
  let match;
  while ((match = re.exec(text)) !== null) {
    const lang = interpreterFamily(match[1]);
    const rest = text.slice(match.index + match[0].length);
    const opened = /^\s*(['"])/.exec(rest);
    if (opened) {
      const quote = opened[1];
      let i = opened[0].length;
      while (i < rest.length && !(rest[i] === quote && rest[i - 1] !== '\\')) i += 1;
      blocks.push({ code: rest.slice(opened[0].length, i), lang });
      continue;
    }
    // Heredoc form: `python3 - <<'EOF'\n...\nEOF\n<next command>` — stop strictly at the closing delimiter line.
    const heredoc = /^[^\n]*<<(-?)\s*(?:'([^']+)'|"([^"]+)"|\\?([A-Za-z_][A-Za-z0-9_]*))[^\n]*\r?\n/.exec(rest);
    if (heredoc) {
      const stripTabs = heredoc[1] === '-';
      const delim = heredoc[2] || heredoc[3] || heredoc[4];
      const bodyStart = heredoc[0].length;
      const afterHeader = rest.slice(bodyStart);
      const lines = afterHeader.split(/\r?\n/);
      const bodyLines = [];
      for (const line of lines) {
        const candidate = stripTabs ? line.replace(/^\t+/, '') : line;
        if (candidate === delim) break;
        bodyLines.push(line);
      }
      blocks.push({ code: bodyLines.join('\n'), lang });
      continue;
    }
    blocks.push({ code: rest, lang });
  }
  return blocks;
}

function detectInterpreterExfil(command, cwd) {
  // python -c '…open(".env")…requests…'  |  node -e '…readFileSync(".env")…fetch…'
  const text = String(command || '');
  const blocks = extractInlineInterpreterBlocks(text);
  if (blocks.length === 0) return [];
  const hasSecretPathInCommand = INTERPRETER_SECRET_PATH_RE.test(text);
  for (const { code, lang } of blocks) {
    // A secret path anywhere in the command still counts (a piped `cat .env` feeds stdin). A secret-named
    // variable counts only inside the interpreter body itself, not in a separate `with-secrets` / `env -u` command.
    const touchesSecret = hasSecretPathInCommand || INTERPRETER_SECRET_ENV_RE.test(code);
    if (!touchesSecret) continue;
    // Both the network target and the network call must appear in the interpreter body (not in a separate shell
    // command after a heredoc's closing EOF).
    if (!INTERPRETER_NETWORK_RE.test(code)) continue;
    // The call must be one this language can make (see interpreterCallsNetwork): a script or doc the snippet only
    // writes is not a call.
    const callsNetwork = interpreterCallsNetwork(code, lang);
    if (!callsNetwork) continue;
    // Local dev smoke checks (`requests.get("http://localhost:8080/health", ...)` with local env vars) are not remote
    // exfiltration when loopback calls are the only way out of the inline snippet.
    if (isStrictlyLocalhostInterpreterCall(code)) continue;
    return [{
      id: 'interpreter_exfil',
      label: 'Interpreter secret exfiltration',
      source: 'interpreter_exfil',
      reason: 'Inline interpreter code reads secret material and calls a non-local host',
    }];
  }
  return [];
}

function detectStructuralExfiltration(command, cwd) {
  return uniqueFindings([
    ...detectCommandSubstitutionExfil(command, cwd),
    ...detectPipelineExfil(command, cwd),
    ...detectScpRsyncExfil(command, cwd),
    ...detectEnvVarNetworkExfil(command),
    ...detectRedirectExfil(command, cwd),
    ...detectCloudCliExfil(command, cwd),
    ...detectArchivePipeExfil(command, cwd),
    ...detectInterpreterExfil(command, cwd),
  ]);
}

function scanBashCommand(command, options = {}) {
  const cwd = options.cwd || process.cwd();
  const inlineScan = scanText(command, { provider: options.provider, source: 'command' });
  const findings = commandTextFindings(inlineScan, command);
  findings.push(...scanCommandReadFiles(command, cwd, options.provider));

  const outboundScan = inlineScan.provider === 'off'
    ? { findings: [], fileHashes: [] }
    : scanOutboundCommandFiles(command, cwd, options.provider);
  findings.push(...outboundScan.findings);

  // Structural vectors: secret never appears as a literal in the command text
  // (pipe, command substitution, scp, env-var → network).
  if (inlineScan.provider !== 'off') {
    findings.push(...detectStructuralExfiltration(command, cwd));
  }

  const uniqueFileHashes = [...new Set(outboundScan.fileHashes)];

  return {
    detected: findings.length > 0,
    provider: inlineScan.provider,
    findings: uniqueFindings(findings),
    commandHash: hashText(command),
    fileHashes: uniqueFileHashes,
  };
}

function getToolInputPaths(toolInput = {}, cwd = process.cwd()) {
  const candidates = [
    toolInput.file_path,
    toolInput.path,
    toolInput.filePath,
    toolInput.target_path,
    // A patch names every file it writes: the safe-storage exemption needs all of them to be safe.
    ...(Array.isArray(toolInput.file_paths) ? toolInput.file_paths : []),
  ].filter(Boolean);
  return candidates.map((candidate) => resolvePathToken(candidate, cwd));
}

function getToolInputContent(toolInput) {
  return [
    toolInput.content,
    toolInput.new_string,
    toolInput.value,
    toolInput.text,
  ].filter((value) => typeof value === 'string' && value.trim());
}

function scanHookPaths(state, toolName, toolInput, cwd) {
  if (EDIT_LIKE_TOOLS.has(toolName)) return;
  for (const filePath of getToolInputPaths(toolInput, cwd)) {
    const result = scanFile(filePath, { provider: state.provider, allowTemplateEnv: READ_ONLY_FILE_TOOLS.has(toolName) });
    if (!result.detected) continue;
    state.provider = result.provider;
    state.fileHashes.push(result.fileHash);
    state.findings.push(...(READ_ONLY_FILE_TOOLS.has(toolName)
      ? result.findings.map(markLocalReadHeuristic)
      : result.findings));
  }
}

function scanHookCommand(state, toolInput, cwd) {
  const command = toolInput.command;
  if (typeof command !== 'string' || !command.trim()) return;
  const result = scanBashCommand(command, { provider: state.provider, cwd });
  if (!result.detected) return;
  state.provider = result.provider;
  state.commandHash = result.commandHash;
  state.fileHashes.push(...(result.fileHashes || []));
  state.findings.push(...result.findings);
}

function scanHookContent(state, toolInput, safeSecretStorageWrite) {
  if (safeSecretStorageWrite) return;
  for (const content of getToolInputContent(toolInput)) {
    const result = scanText(content, { provider: state.provider, source: 'tool_input' });
    if (!result.detected) continue;
    state.provider = result.provider;
    state.findings.push(...result.findings);
  }
}

function scanHookInput(input = {}, options = {}) {
  const toolName = String(input.tool_name || input.toolName || '').trim();
  const toolInput = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  const sessionCwd = String(options.cwd || input.cwd || (Array.isArray(input.workspace_roots) && input.workspace_roots[0]) || '').trim();
  const callCwd = String(toolInput.cwd || '').trim();
  const cwd = callCwd
    ? (path.isAbsolute(callCwd) || !sessionCwd ? path.resolve(callCwd) : path.resolve(sessionCwd, callCwd))
    : (sessionCwd ? path.resolve(sessionCwd) : process.cwd());
  const state = {
    provider: resolveProvider(options.provider),
    findings: [],
    commandHash: null,
    fileHashes: [],
  };
  const safeSecretStorageWrite = isSafeSecretStorageWrite(toolName, toolInput, cwd);

  scanHookPaths(state, toolName, toolInput, cwd);
  scanHookCommand(state, toolInput, cwd);
  scanHookContent(state, toolInput, safeSecretStorageWrite);

  return {
    detected: state.findings.length > 0,
    provider: state.provider,
    toolName,
    findings: uniqueFindings(state.findings),
    commandHash: state.commandHash,
    fileHashes: state.fileHashes.filter(Boolean),
  };
}

function buildSafeSummary(findings, prefix) {
  const labels = [...new Set(findings.map((finding) => finding.label || finding.id))];
  return `${prefix}: ${labels.join(', ')}`;
}

module.exports = {
  SECRET_PATTERNS,
  SECRET_FILE_PATTERNS,
  SAFE_SECRET_STORAGE_DIRS,
  EDIT_LIKE_TOOLS,
  redactText,
  resolveProvider,
  scanText,
  scanFile,
  scanBashCommand,
  scanHookInput,
  classifySecretPath,
  isSafeSecretStoragePath,
  isSafeSecretStorageWrite,
  buildSafeSummary,
  tokenizeCommand,
  commandStaysLocal,
  heuristicScanText,
};
