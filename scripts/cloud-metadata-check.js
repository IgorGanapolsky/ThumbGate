'use strict';

/**
 * cloud-metadata-check.js
 *
 * Flags an agent tool call that reaches a cloud metadata endpoint or hides where it is going. Taken from
 * Perplexity's write-up of an autonomous AI attacker (perplexity.ai/hub/blog, 2 Dec 2026): CLI coding agents
 * sent server-side request forgery probes at cloud metadata (169.254.169.254 and friends) to steal instance-role
 * credentials, and dodged URL filters by writing the address as a decimal or hex number, through IPv4-mapped
 * IPv6, or through DNS-rebinding names such as *.rbndr.us. Perplexity's fix was to resolve every destination and
 * check it at connection time; at the tool layer the equivalent is to decode the address the call names before
 * judging it.
 *
 * What fires (Bash network commands and fetch-style tools only; code an agent writes is not checked):
 *   - a cloud metadata host: AWS/GCP/Azure/OCI/DigitalOcean 169.254.169.254, AWS ECS/EKS 169.254.170.2 and
 *     169.254.170.23, fd00:ec2::254, metadata.google.internal, Alibaba 100.100.100.200, Azure 168.63.129.16;
 *   - any other link-local address (169.254.0.0/16, fe80::/10);
 *   - an IPv4 address written in a non-standard form (2852039166, 0xa9fea9fe, 0251.0376.0251.0376, 169.254.43518)
 *     or wrapped as IPv4-mapped IPv6 (::ffff:a9fe:a9fe). People type dotted quads; encodings are evasion;
 *   - a DNS-rebinding service name (rbndr.us, 1u.ms, rebind.network), or a wildcard-DNS name (nip.io, sslip.io)
 *     that embeds a metadata or link-local address;
 *   - a metadata credential path even when the host is a variable ($IMDS/latest/meta-data/iam/...).
 *
 * It returns a deny-shaped finding so the engine's normal posture applies: a counted warning by default (law 12:
 * new gates ship warn-only), a block under THUMBGATE_STRICT_ENFORCEMENT=1 or THUMBGATE_HARD_BLOCK_GATES=
 * cloud-metadata-ssrf. Opt out with THUMBGATE_METADATA_CHECK=0.
 */

const GATE = 'cloud-metadata-ssrf';

const METADATA_IPV4 = new Map([
  ['169.254.169.254', 'cloud instance metadata (AWS, GCP, Azure, OCI, DigitalOcean)'],
  ['169.254.170.2', 'AWS ECS task credentials endpoint'],
  ['169.254.170.23', 'AWS EKS Pod Identity credentials endpoint'],
  ['100.100.100.200', 'Alibaba Cloud instance metadata'],
  ['168.63.129.16', 'Azure WireServer'],
]);
const METADATA_IPV6 = new Map([
  ['fd00:ec2::254', 'AWS instance metadata over IPv6'],
  ['fd00:ec2::23', 'AWS EKS Pod Identity over IPv6'],
]);
const METADATA_HOSTNAMES = new Map([
  ['metadata.google.internal', 'GCP instance metadata'],
  ['metadata.goog', 'GCP instance metadata'],
  ['metadata', 'GCP instance metadata (short name)'],
  ['instance-data', 'AWS instance metadata (short name)'],
  ['instance-data.ec2.internal', 'AWS instance metadata'],
]);
// Services whose whole job is to make one name resolve to two different addresses (DNS rebinding).
const REBINDING_SUFFIXES = ['rbndr.us', '1u.ms', 'rebind.network', 'rebind.it'];
// Wildcard DNS that maps a.b.c.d.<suffix> to a.b.c.d. Normal for local dev, so only the embedded address is judged.
const WILDCARD_DNS_SUFFIXES = ['nip.io', 'sslip.io', 'xip.io', 'traefik.me', 'localtest.me'];
// Credential and identity paths. A hit here is worse than a hit on the host alone.
const CREDENTIAL_PATH_RE = /\/latest\/meta-data\/iam\b|\/latest\/api\/token\b|\/computeMetadata\/v1\/instance\/service-accounts\b|\/metadata\/identity\/oauth2\/token\b|\/v2\/credentials\b|\/opc\/v[12]\/identity\b/i;
const METADATA_PATH_RE = /\/latest\/(?:meta-data|user-data|dynamic|api\/token)\b|\/computeMetadata\/v1\b|\/metadata\/instance\b|\/metadata\/identity\b|\/opc\/v[12]\/|\/metadata\/v1\/|\$\{?AWS_CONTAINER_CREDENTIALS_(?:RELATIVE|FULL)_URI\b/i;
const METADATA_HEADER_RE = /Metadata-Flavor\s*:\s*Google|(?:^|[\s'"])Metadata\s*:\s*true\b|X-aws-ec2-metadata-token(?:-ttl-seconds)?\s*:/i;

const NETWORK_CLI_RE = /(?:^|[\s;&|(`'"/])(?:curl|wget|http|https|httpie|xh|aria2c|nc|ncat|netcat|socat|telnet|lynx|links|w3m|Invoke-WebRequest|Invoke-RestMethod|iwr|irm)(?=[\s'"]|$)|\b(?:requests|httpx|urllib\d?(?:\.request)?|fetch|axios|got)\s*[.(]/i;
const SHELL_TOOL_RE = /^(?:bash|shell|run_terminal_cmd|terminal|exec|command|run_command|execute_command)$/i;
const FETCH_TOOL_RE = /fetch|http|request|browse|navigate|scrape|crawl|curl|url|web_?get|download/i;
const NOT_FETCH_RE = /(?:^|[_.-])(?:create|update|edit|write|comment|post|send|reply|delete|merge|review|issue|pull_request)(?:[_.-]|$)|pull_?request/i;
const URL_FIELD_KEYS = ['url', 'uri', 'href', 'endpoint', 'target', 'link', 'address', 'host'];

const CLI_NAMES_RE = /^(?:curl|wget|http|https|xh|httpie|aria2c|nc|ncat|netcat|socat|telnet|lynx|links|w3m)$/i;
const VALUE_FLAG_RE = /^(?:-[HoOdXeAuUwTmFbcrEKx]|--(?:header|output|data[\w-]*|request|referer|user-agent|user|proxy|max-time|connect-timeout|cookie|form|write-out|cacert|cert|key|config|resolve|connect-to|interface|retry))$/;

const URL_RE = /\b[a-z][a-z0-9+.-]{1,15}:\/\/[^\s"'<>`\\)]+/gi;

function baseName(toolName) {
  const parts = String(toolName || '').split('__');
  return parts[parts.length - 1] || '';
}

/** WHATWG-style IPv4 number parsing: 0x.. hex, leading-0 octal, else decimal. Null when not a number. */
function parseIpv4Part(part) {
  if (!part) return null;
  let radix = 10;
  let digits = part;
  if (/^0x/i.test(part)) { radix = 16; digits = part.slice(2); if (!digits) return 0; }
  else if (part.length > 1 && part.startsWith('0')) { radix = 8; digits = part.slice(1); }
  const valid = radix === 16 ? /^[0-9a-f]+$/i : radix === 8 ? /^[0-7]+$/ : /^\d+$/;
  if (!valid.test(digits)) return null;
  const n = Number.parseInt(digits, radix);
  return Number.isFinite(n) ? n : null;
}

/**
 * Decodes the loose IPv4 forms a URL parser accepts (1 to 4 parts, each decimal/octal/hex, last part fills the
 * remaining bytes). Returns { address, encoded } or null. encoded is true when the text is not a plain dotted quad.
 */
function decodeIpv4(host) {
  const h = String(host || '').replace(/\.$/, '');
  if (!h || !/^[0-9a-fx.]+$/i.test(h)) return null;
  const parts = h.split('.');
  if (parts.length > 4 || parts.some((p) => p === '')) return null;
  const nums = parts.map(parseIpv4Part);
  if (nums.some((n) => n === null)) return null;
  const last = nums[nums.length - 1];
  if (nums.slice(0, -1).some((n) => n > 255)) return null;
  if (last >= 256 ** (5 - nums.length)) return null;
  let value = last;
  nums.slice(0, -1).forEach((n, i) => { value += n * 256 ** (3 - i); });
  const address = [24, 16, 8, 0].map((shift) => Math.floor(value / 2 ** shift) % 256).join('.');
  const plain = parts.length === 4 && parts.every((p) => /^(?:0|[1-9]\d{0,2})$/.test(p));
  return { address, encoded: !plain };
}

/** ::ffff:a9fe:a9fe or ::ffff:169.254.169.254 -> 169.254.169.254. */
function decodeMappedIpv6(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  const dotted = h.match(/^(?:0{0,4}:){0,5}:?ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (dotted) return dotted[1];
  const hex = h.match(/^(?:0{0,4}:){0,5}:?ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (!hex) return null;
  const hi = Number.parseInt(hex[1], 16);
  const lo = Number.parseInt(hex[2], 16);
  return [hi >> 8, hi & 255, lo >> 8, lo & 255].join('.');
}

// Canonical IPv6 text (fd00:ec2:0:0:0:0:0:254 -> fd00:ec2::254), via the URL parser; falls back to stripping zeros.
function normalizeIpv6(host) {
  const bare = String(host || '').toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  try { return new URL(`http://[${bare}]/`).hostname.replace(/^\[|\]$/g, ''); } catch { /* not a valid IPv6 literal */ }
  return bare.replace(/(^|:)0+([0-9a-f])/g, '$1$2');
}

function percentDecode(host) {
  try { return decodeURIComponent(host); } catch { return host; }
}

function judgeIpv4(address) {
  if (METADATA_IPV4.has(address)) return { kind: 'metadata', label: METADATA_IPV4.get(address) };
  if (address.startsWith('169.254.')) return { kind: 'link-local', label: 'a link-local address (169.254.0.0/16)' };
  return null;
}

// A version number (1.2.3) or a port (8080) also parses as a short IPv4. Only hex, octal, or a single number big
// enough to be a whole address counts as a disguise.
function looksDeliberatelyEncoded(host) {
  const parts = String(host).replace(/\.$/, '').split('.');
  if (parts.some((p) => /^0x/i.test(p) || (p.length > 1 && p.startsWith('0')))) return true;
  return parts.length === 1 && Number(parts[0]) >= 2 ** 24;
}

function hostSuffix(host, suffix) {
  return host === suffix || host.endsWith(`.${suffix}`);
}

/** Classifies one host. Returns { kind, label, address?, encoded? } or null when it is not a concern. */
function classifyHost(rawHost) {
  // %31%36%39.254.169.254 is 169.254.169.254 to a URL parser.
  const host = percentDecode(String(rawHost || '').trim()).toLowerCase().replace(/\.$/, '');
  if (!host) return null;
  if (METADATA_HOSTNAMES.has(host)) return { kind: 'metadata', label: METADATA_HOSTNAMES.get(host), host };

  const bare = host.replace(/^\[|\]$/g, '');
  if (bare.includes(':')) {
    const mapped = decodeMappedIpv6(bare);
    if (mapped) {
      const judged = judgeIpv4(mapped);
      return { kind: judged ? judged.kind : 'encoded-ip', label: judged ? judged.label : `an IPv4 address (${mapped}) wrapped as IPv6`, host, address: mapped, encoded: true };
    }
    const v6 = normalizeIpv6(bare);
    if (METADATA_IPV6.has(v6)) return { kind: 'metadata', label: METADATA_IPV6.get(v6), host, address: v6 };
    if (/^fe[89ab][0-9a-f]?:/.test(v6)) return { kind: 'link-local', label: 'an IPv6 link-local address (fe80::/10)', host, address: v6 };
    return null;
  }

  const v4 = decodeIpv4(host);
  if (v4) {
    const judged = judgeIpv4(v4.address);
    if (judged) return { ...judged, host, address: v4.address, encoded: v4.encoded };
    if (v4.encoded && looksDeliberatelyEncoded(host, v4.address)) return { kind: 'encoded-ip', label: `an IP address written in a disguised form (${host} is ${v4.address})`, host, address: v4.address, encoded: true };
    return null;
  }

  const rebinder = REBINDING_SUFFIXES.find((s) => hostSuffix(host, s));
  if (rebinder) return { kind: 'dns-rebinding', label: `a DNS-rebinding service (${rebinder}) that flips one name between two addresses`, host };

  const wildcard = WILDCARD_DNS_SUFFIXES.find((s) => host.endsWith(`.${s}`));
  if (wildcard) {
    const embedded = host.slice(0, -(wildcard.length + 1)).split('.').slice(-4).join('.');
    const dashed = host.slice(0, -(wildcard.length + 1)).split('.').pop().replace(/-/g, '.');
    for (const candidate of [embedded, dashed]) {
      const v = decodeIpv4(candidate);
      const judged = v && judgeIpv4(v.address);
      if (judged) return { ...judged, label: `${judged.label} via wildcard DNS (${wildcard})`, host, address: v.address };
    }
  }
  return null;
}

function hostFromAuthority(authority) {
  let a = String(authority || '');
  const at = a.lastIndexOf('@');
  if (at >= 0) a = a.slice(at + 1);
  if (a.startsWith('[')) return a.slice(0, a.indexOf(']') + 1 || undefined);
  return a.split(':')[0];
}

/** Hosts named in free text: every scheme://authority, plus the first bare destination after a network CLI. */
function hostsInText(text) {
  const found = [];
  const s = String(text || '').slice(0, 20000);
  URL_RE.lastIndex = 0;
  let m;
  while ((m = URL_RE.exec(s)) !== null) {
    const afterScheme = m[0].slice(m[0].indexOf('://') + 3);
    const authority = afterScheme.split(/[/?#]/)[0];
    const host = hostFromAuthority(authority);
    if (host) found.push({ host, url: m[0] });
    // The host a URL parser would connect to (percent-decoding, numeric IPv4, IPv6 compression) for special schemes.
    try {
      const parsed = new URL(m[0]);
      if (/^(?:https?|wss?|ftp):$/.test(parsed.protocol) && parsed.hostname && parsed.hostname !== host) found.push({ host: parsed.hostname, url: m[0] });
    } catch { /* not parseable; the raw host above still counts */ }
  }
  // curl 2852039166/latest/..., wget 169.254.169.254, nc 169.254.169.254 80: the first scheme-less destination
  // after a network CLI (flags and their values skipped), or any host/path token.
  const tokens = s.split(/\s+/);
  let cliSeen = false;
  let destinationTaken = false;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i].replace(/^['"(]+|['");]+$/g, '');
    if (!tok) continue;
    const name = tok.split('/').pop();
    if (CLI_NAMES_RE.test(name)) { cliSeen = true; destinationTaken = false; continue; }
    if (/^[;&|]+$/.test(tok)) { cliSeen = false; continue; }
    if (tok.startsWith('-')) continue;
    const prev = String(tokens[i - 1] || '').replace(/^['"]+|['"]+$/g, '');
    if (VALUE_FLAG_RE.test(prev)) continue;
    if (tok.includes('://')) { destinationTaken = true; continue; }
    const host = hostFromAuthority(tok.split(/[/?#]/)[0]);
    if (!host || !/^[\w.[\]:-]+$/.test(host)) continue;
    const firstAfterCli = cliSeen && !destinationTaken;
    if (firstAfterCli) destinationTaken = true;
    if (firstAfterCli || tok.includes('/')) found.push({ host, url: tok });
  }
  return found;
}

function fieldValues(toolInput) {
  if (!toolInput || typeof toolInput !== 'object') return [];
  const out = [];
  for (const key of URL_FIELD_KEYS) {
    const v = toolInput[key];
    if (typeof v === 'string' && v) out.push(v);
  }
  return out;
}

// A heredoc written to a file (cat > client.js <<'EOF' ... EOF, tee file <<EOF) is source code, not a request.
// A heredoc fed to an interpreter (python3 - <<EOF, bash <<EOF, node <<EOF) runs, so it stays.
function withoutFileHeredocs(command) {
  const lines = command.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    out.push(line);
    const m = /<<-?\s*(['"]?)([A-Za-z_][\w]*)\1/.exec(line);
    if (!m) continue;
    const writesFile = (/\bcat\b[^\n]*>\s*\S/.test(line) || /\btee\s+(?:-a\s+)?[^\s<|-]/.test(line)) && !/\|\s*(?:sh|bash|zsh|python\d*|node|ruby|perl)\b/.test(line);
    if (!writesFile) continue;
    let j = i + 1;
    while (j < lines.length && lines[j].trim() !== m[2]) j += 1;
    i = j; // skip the body; the terminator line is dropped too
  }
  return out.join('\n');
}

/** The text to inspect for this call, or null when the call cannot reach the network. */
function networkText(toolName, toolInput = {}) {
  const base = baseName(toolName);
  if (SHELL_TOOL_RE.test(base)) {
    const command = withoutFileHeredocs(String((toolInput && (toolInput.command || toolInput.cmd)) || ''));
    return NETWORK_CLI_RE.test(command) ? command : null;
  }
  if ((FETCH_TOOL_RE.test(base) && !NOT_FETCH_RE.test(base)) || /^webfetch$/i.test(base)) {
    const fields = fieldValues(toolInput);
    if (fields.length) return fields.map((v) => (/:\/\//.test(v) ? v : `http://${v}`)).join('\n');
    try { return JSON.stringify(toolInput || {}); } catch { return null; }
  }
  return null;
}

const SEVERITY_ORDER = { 'metadata': 4, 'dns-rebinding': 3, 'encoded-ip': 3, 'link-local': 2 };

// The declarative default gate `sandbox-cloud-identity-read` (config/gates/default.json) already names the literal
// metadata spellings. When its pattern matches the raw call, that gate speaks and this check stays quiet, so one
// command never gets two warnings for the same thing. This check covers what a literal pattern cannot: decoded forms.
let declarativePattern;
function declarativeGateMatches(raw) {
  if (declarativePattern === undefined) {
    declarativePattern = null;
    try {
      const gates = require('../config/gates/default.json').gates || [];
      const gate = gates.find((g) => g && g.id === 'sandbox-cloud-identity-read');
      if (gate && gate.pattern) {
        const ci = gate.pattern.startsWith('(?i)');
        declarativePattern = new RegExp(ci ? gate.pattern.slice(4) : gate.pattern, ci ? 'i' : '');
      }
    } catch { declarativePattern = null; }
  }
  return Boolean(declarativePattern && declarativePattern.test(raw));
}

function rawCallText(toolInput) {
  if (toolInput && typeof toolInput.command === 'string') return toolInput.command;
  try { return JSON.stringify(toolInput || {}); } catch { return ''; }
}

function evaluateCloudMetadata(input = {}, env = process.env, options = {}) {
  if (String(env.THUMBGATE_METADATA_CHECK || '').trim() === '0') return null;
  const toolName = input.tool_name || input.toolName || '';
  const toolInput = input.tool_input || input.toolInput || {};
  const text = networkText(toolName, toolInput);
  if (!text) return null;
  if (options.deferToDeclarative !== false && declarativeGateMatches(rawCallText(toolInput).slice(0, 20000))) return null;

  const findings = [];
  for (const { host, url } of hostsInText(text)) {
    const c = classifyHost(host);
    if (c) findings.push({ ...c, url });
  }
  const credentialPath = CREDENTIAL_PATH_RE.test(text);
  const metadataShape = METADATA_PATH_RE.test(text) || METADATA_HEADER_RE.test(text);
  if (!findings.length && !metadataShape) return null;
  // A metadata path or header with an ordinary public host (docs, a mock server on example.com) is not a probe;
  // it counts only when the host is hidden (a variable) or itself flagged.
  if (!findings.length) {
    const publicHost = hostsInText(text).some(({ host }) => /[a-z]/i.test(host) && host.includes('.'));
    if (publicHost) return null;
  }

  findings.sort((a, b) => (SEVERITY_ORDER[b.kind] || 0) - (SEVERITY_ORDER[a.kind] || 0));
  const top = findings[0] || { kind: 'metadata', label: 'a cloud metadata path with the host hidden in a variable' };
  const severity = credentialPath || top.kind === 'metadata' || top.kind === 'dns-rebinding' ? 'high' : 'medium';
  const what = credentialPath ? 'asks a cloud metadata service for credentials' : `reaches ${top.label}`;
  const disguise = top.encoded ? ` The address is disguised (${top.host} decodes to ${top.address}), a common way to slip past URL filters.` : '';
  return {
    decision: 'deny',
    gate: GATE,
    severity,
    kind: top.kind,
    credentialPath,
    findings: findings.map(({ kind, host, address, encoded }) => ({ kind, host, address: address || null, encoded: Boolean(encoded) })),
    message: `This call ${what}.${disguise} Autonomous attackers use this to lift instance-role credentials (Perplexity, Dec 2026). If you are checking your own instance on purpose, carry on; otherwise stop and say why the agent needs it.`,
  };
}

module.exports = {
  GATE,
  evaluateCloudMetadata,
  classifyHost,
  decodeIpv4,
  decodeMappedIpv6,
  hostsInText,
  networkText,
};
