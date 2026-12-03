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
  ['192.0.0.192', 'Oracle Cloud legacy instance metadata'],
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
  ['metadata.tencentyun.com', 'Tencent Cloud instance metadata'],
  ['metadata.platformequinix.com', 'Equinix Metal instance metadata'],
]);
// Services whose whole job is to make one name resolve to two different addresses (DNS rebinding).
const REBINDING_SUFFIXES = ['rbndr.us', '1u.ms', 'rebind.network', 'rebind.it'];
// Wildcard DNS that maps a.b.c.d.<suffix> to a.b.c.d. Normal for local dev, so only the embedded address is judged.
const WILDCARD_DNS_SUFFIXES = ['nip.io', 'sslip.io', 'xip.io', 'traefik.me', 'localtest.me'];
// Credential and identity paths. A hit here is worse than a hit on the host alone.
const CREDENTIAL_PATH_RE = /\/latest\/meta-data\/iam\b|\/latest\/api\/token\b|\/computeMetadata\/v1\/instance\/service-accounts\b|\/metadata\/identity\/oauth2\/token\b|\/v2\/credentials\b|\/opc\/v[12]\/identity\b/i;
const METADATA_PATH_RE = /\/latest\/(?:meta-data|user-data|dynamic|api\/token)\b|\/computeMetadata\/v1\b|\/metadata\/instance\b|\/metadata\/identity\b|\/opc\/v[12]\/|\/metadata\/v1\/|\$\{?AWS_CONTAINER_CREDENTIALS_(?:RELATIVE|FULL)_URI\b/i;
const METADATA_HEADER_RE = /Metadata-Flavor\s*:\s*Google|(?:^|[\s'"])Metadata\s*:\s*true\b|X-aws-ec2-metadata-token(?:-ttl-seconds)?\s*:/i;

const SHELL_TOOL_RE = /^(?:bash|shell|run_terminal_cmd|terminal|exec|command|run_command|execute_command)$/i;
const FETCH_TOOL_RE = /fetch|http|request|browse|navigate|scrape|crawl|curl|url|web_?get|download/i;
const NOT_FETCH_RE = /(?:^|[_.-])(?:create|update|edit|write|comment|post|send|reply|delete|merge|review|issue|pull_?request)(?:[_.-]|$)/i;
const URL_FIELD_KEYS = ['url', 'uri', 'href', 'endpoint', 'target', 'link', 'address', 'host'];

const CLI_NAMES_RE = /^(?:curl|wget|http|https|xh|httpie|aria2c|nc|ncat|netcat|socat|telnet|lynx|links|w3m|openssl|Invoke-WebRequest|Invoke-RestMethod|iwr|irm)$/i;
const VALUE_FLAG_RE = /^(?:-[HoOdXeAuUwTmFbcrEKx]|--(?:header|output|data[\w-]*|request|referer|user-agent|user|proxy|max-time|connect-timeout|cookie|form|write-out|cacert|cert|key|config|resolve|connect-to|interface|retry))$/;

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
  // ::ffff:a9fe:a9fe (mapped), ::a9fe:a9fe (IPv4-compatible), 64:ff9b::a9fe:a9fe (NAT64).
  const hex = h.match(/^(?:(?:0{0,4}:){0,5}:?ffff|:|64:ff9b:):([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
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
    if (v4.encoded && looksDeliberatelyEncoded(host)) return { kind: 'encoded-ip', label: `an IP address written in a disguised form (${host} is ${v4.address})`, host, address: v4.address, encoded: true };
    return null;
  }
  const rebinder = REBINDING_SUFFIXES.find((s) => hostSuffix(host, s));
  if (rebinder) return { kind: 'dns-rebinding', label: `a DNS-rebinding service (${rebinder}) that flips one name between two addresses`, host };
  const wildcard = WILDCARD_DNS_SUFFIXES.find((s) => host.endsWith(`.${s}`));
  if (wildcard) {
    // nip.io/sslip.io forms: 169.254.169.254.nip.io, x-169-254-169-254.nip.io, a9fea9fe.nip.io, x-a9fea9fe.nip.io,
    // and sslip.io IPv6 dashes (fe80--1.sslip.io).
    const prefix = host.slice(0, -(wildcard.length + 1));
    const candidates = [];
    const quad = /(\d{1,3})[.-](\d{1,3})[.-](\d{1,3})[.-](\d{1,3})$/.exec(prefix);
    if (quad) candidates.push(quad.slice(1).join('.'));
    const hex8 = /(?:^|[.-])([0-9a-f]{8})$/i.exec(prefix);
    if (hex8) candidates.push(`0x${hex8[1]}`);
    for (const candidate of candidates) {
      const v = decodeIpv4(candidate);
      const judged = v && judgeIpv4(v.address);
      if (judged) return { ...judged, label: `${judged.label} via wildcard DNS (${wildcard})`, host, address: v.address };
    }
    const lastLabel = prefix.split('.').pop();
    if (lastLabel.includes('--')) {
      const inner = classifyHost(`[${lastLabel.replace(/-/g, ':')}]`);
      if (inner) return { ...inner, label: `${inner.label} via wildcard DNS (${wildcard})`, host };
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

const MAX_SCAN_CHARS = 20000;
const LEAD_TRIM = new Set(['\'', '"', '(']);
const TAIL_TRIM = new Set(['\'', '"', ')', ';']);

/** Strips wrapping quotes and parens in one linear pass (no regex backtracking on attacker text). */
function trimToken(tok) {
  let start = 0;
  let end = tok.length;
  while (start < end && LEAD_TRIM.has(tok[start])) start += 1;
  while (end > start && TAIL_TRIM.has(tok[end - 1])) end -= 1;
  return tok.slice(start, end);
}

/**
 * Shell spellings that split an address: 169.2''54.169.254, 1\69.254.169.254, curl globbing 169.254.169.25{4}.
 * The raw text plus one copy with quotes and backslashes removed and single-option braces expanded.
 */
function shellVariants(text) {
  const joined = text.replace(/['"\\]/g, '').replace(/\{([^{},\s]{0,64})\}/g, '$1');
  return joined === text ? [text] : [text, joined];
}

// http:169.254.169.254, http:/x, http:\\x and http://x all reach the same host in a WHATWG parser (Node fetch).
const SPECIAL_URL_RE = /\b(?:https?|wss?|ftp):[\\/]*[^\s"'<>`)]+/gi;
// Any other scheme (gopher://, dict://, file://) is read from its authority only.
const URL_RE = /\b[a-z][a-z0-9+.-]{1,15}:\/\/[^\s"'<>`)]+/gi;
// Flags whose value names where curl really connects: --resolve host:port:addr, --connect-to h:p:addr:port, proxies.
const ROUTE_FLAG_RE = /^(?:--resolve|--connect-to|-x|--proxy|--preproxy|--socks[45]h?|--proxy1\.0|-connect)$/;
// NO_PROXY lists hosts that skip the proxy, so it says nothing about the destination.
const PROXY_ENV_RE = /^(?:https?|all|ftp)?_?proxy=(.+)$/i;

/** Every host a URL in the text could connect to: the raw authority, the part after the last @, and WHATWG's host. */
function urlHosts(s, found) {
  SPECIAL_URL_RE.lastIndex = 0;
  let m;
  while ((m = SPECIAL_URL_RE.exec(s)) !== null) {
    const url = m[0];
    const rest = url.slice(url.indexOf(':') + 1).replace(/^[\\/]+/, '');
    const authority = rest.split(/[/?#]/)[0]; // a backslash is not a delimiter here: Python's urllib reads past it
    const raw = hostFromAuthority(authority);
    if (raw) found.push({ host: raw, url, inUrl: true });
    try {
      const parsed = new URL(url);
      if (parsed.hostname && parsed.hostname !== raw) found.push({ host: parsed.hostname, url, inUrl: true });
    } catch { /* not parseable; the raw host still counts */ }
  }
  URL_RE.lastIndex = 0;
  while ((m = URL_RE.exec(s)) !== null) {
    if (/^(?:https?|wss?|ftp):/i.test(m[0])) continue;
    const host = hostFromAuthority(m[0].slice(m[0].indexOf('://') + 3).split(/[/?#]/)[0]);
    if (host) found.push({ host, url: m[0], inUrl: true });
  }
}

/** --resolve a.com:80:169.254.169.254 and --connect-to ::169.254.169.254: every part could be the real address. */
function routeValueHosts(value) {
  const v = trimToken(value);
  const out = [];
  const bracketed = v.match(/\[[^\]]+\]/g) || [];
  out.push(...bracketed);
  for (const part of v.replace(/\[[^\]]+\]/g, ' ').split(/[:\s]+/)) if (part && !/^\d{1,5}$/.test(part)) out.push(part);
  return out;
}

function proxyHost(value) {
  const v = trimToken(value).replace(/^[a-z0-9+.-]+:\/\//i, '');
  return hostFromAuthority(v.split(/[/?#]/)[0]);
}

/**
 * Hosts named in free text: URLs, curl's routing flags and proxy variables, the first destination after a network
 * CLI, and host/path tokens in that CLI's own arguments.
 */
function hostsInText(text) {
  const found = [];
  const s = String(text || '').slice(0, 2 * MAX_SCAN_CHARS + 1); // networkText's head + tail
  for (const variant of shellVariants(s)) {
    urlHosts(variant, found);
    // Bash's own sockets: exec 3<>/dev/tcp/169.254.169.254/80.
    const socketRe = /\/dev\/(?:tcp|udp)\/([^/\s'"]{1,255})\//g;
    let sm;
    while ((sm = socketRe.exec(variant)) !== null) found.push({ host: sm[1], url: sm[0] });
    const tokens = variant.split(/\s+/);
    let cliSeen = false;
    let destinationTaken = false;
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = trimToken(tokens[i]);
      if (!tok) continue;
      const proxy = PROXY_ENV_RE.exec(tok);
      if (proxy) { const h = proxyHost(proxy[1]); if (h) found.push({ host: h, url: tok }); continue; }
      const attached = /^(?:-x|--proxy=|--preproxy=|--resolve=|--connect-to=|--socks[45]h?=)(.+)$/.exec(tok);
      if (attached) {
        const flag = tok.startsWith('--resolve') || tok.startsWith('--connect-to');
        for (const h of (flag ? routeValueHosts(attached[1]) : [proxyHost(attached[1])])) if (h) found.push({ host: h, url: tok });
        continue;
      }
      const prev = trimToken(String(tokens[i - 1] || ''));
      if (ROUTE_FLAG_RE.test(prev)) {
        const hosts = /^(?:--resolve|--connect-to)$/.test(prev) ? routeValueHosts(tok) : [proxyHost(tok)];
        for (const h of hosts) if (h) found.push({ host: h, url: tok });
        continue;
      }
      if (/^[;&|]+$/.test(tok)) { cliSeen = false; continue; }
      if (CLI_NAMES_RE.test(tok) || (tok.includes('/') && CLI_NAMES_RE.test(tok.slice(tok.lastIndexOf('/') + 1)) && /^(?:\/|\.\/)?(?:usr\/)?(?:local\/)?s?bin\//.test(tok))) {
        cliSeen = true; destinationTaken = false; continue;
      }
      if (tok.startsWith('-')) continue;
      if (VALUE_FLAG_RE.test(prev)) continue;
      if (/^--[\w-]+$/.test(prev) && /^\d{1,7}(?:\.\d{1,3})?$/.test(tok)) continue; // --retry-delay 010, --max-filesize 100
      if (tok.includes('://') || /^(?:https?|wss?|ftp):/i.test(tok)) { destinationTaken = true; continue; }
      if (!cliSeen) continue; // a path in some other command's arguments (tar -C 20261203/) is not a destination
      // socat addresses: TCP:host:port, TCP4:, UDP:, OPENSSL:, SSL:
      const host = hostFromAuthority(tok.replace(/^(?:TCP[46]?|UDP[46]?|OPENSSL|SSL|TCP-CONNECT|TCP4-CONNECT|TCP6-CONNECT):/i, '').split(/[/?#]/)[0]);
      if (!host || !/^[\w.[\]:-]+$/.test(host)) continue;
      const firstAfterCli = !destinationTaken;
      destinationTaken = true;
      if (firstAfterCli || tok.includes('/')) found.push({ host, url: tok });
    }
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

const HEREDOC_RE = /<<-?[ \t]*(['"]?)([A-Za-z_]\w{0,40})\1/;
const RUNS_STDIN_RE = /\|\s*(?:sh|bash|zsh|python\d*|node|ruby|perl)\b/;

/** The file a heredoc line writes (cat > f, cat >> f, tee [-a] f), found token by token. Null when it writes none. */
function heredocTarget(line) {
  // Only the part of the line that holds the `<<` decides: `python3 - <<EOF | tee log` feeds python, not tee.
  const part = line.split(/\|\|?|;|&&/).find((p) => p.includes('<<')) || '';
  const tokens = part.split(/\s+/).filter(Boolean);
  while (tokens.length && (/^(?:sudo|doas|command|exec)$/.test(tokens[0]) || /^[A-Za-z_]\w*=/.test(tokens[0]))) tokens.shift();
  if (tokens[0] === 'cat') {
    for (let i = 0; i < tokens.length; i += 1) {
      const t = tokens[i];
      if (t === '>' || t === '>>') return tokens[i + 1] || null;
      if (t.startsWith('>') && !t.startsWith('>&')) return t.replace(/^>+/, '') || null;
    }
  }
  const tee = tokens[0] === 'tee' ? 0 : -1;
  if (tee >= 0) {
    let j = tee + 1;
    if (tokens[j] === '-a') j += 1;
    const target = tokens[j];
    if (target && !target.startsWith('<') && !target.startsWith('-')) return target;
  }
  return null;
}

// A heredoc written to a file (cat > client.js <<'EOF' ... EOF, tee file <<EOF) is source code, not a request,
// unless the same command then runs that file. A heredoc fed to an interpreter (python3 - <<EOF) runs, so it stays.
const RUNS_LATER_RE = /[*?]|>\(|\bsource\b|(?:^|[;&|])[ \t]*\.[ \t]/;
const MAX_FILE_HEREDOCS = 50;
function withoutFileHeredocs(command) {
  const lines = command.split('\n');
  // runsLater[i]: a line at or after i holds a glob, source, `. f` or >(...), so a written file may run. One pass.
  const runsLater = new Array(lines.length + 1).fill(false);
  for (let k = lines.length - 1; k >= 0; k -= 1) runsLater[k] = runsLater[k + 1] || RUNS_LATER_RE.test(lines[k]);
  const out = [];
  let handled = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    out.push(line);
    const m = HEREDOC_RE.exec(line);
    if (!m || RUNS_STDIN_RE.test(line)) continue;
    const target = heredocTarget(line);
    if (!target || handled >= MAX_FILE_HEREDOCS) continue; // past the limit, bodies are read (fails toward warning)
    handled += 1;
    let j = i + 1;
    while (j < lines.length && lines[j].trim() !== m[2]) j += 1;
    const after = lines.slice(j + 1).join('\n');
    const base = trimToken(target).split('/').pop();
    // Written, then run or sourced in the same command (by name, a glob, `source`, `. f` or a `>(...)` process
    // substitution): keep the body.
    if ((base && after.includes(base)) || runsLater[j + 1] || />\(/.test(line)) continue;
    i = j; // skip the body; the terminator line is dropped too
  }
  return out.join('\n');
}

// A network CLI counts only in command position: the start of a line; after ; & | ( { ! ` $( or a do/then/else
// keyword; after find -exec; or at the start of a nested `sh -c "..."`. Wrappers (sudo, doas, env, timeout, nohup,
// time, nice, command, exec, stdbuf, xargs, busybox, watch, strace, parallel) with their flags, flag values and
// numbers, and VAR=value prefixes, may come first. The CLI name may be
// written \curl, "curl" or 'curl'. `grep "curl http://..."`, `git commit -m "curl ..."` and `echo curl` are data.
// Each branch consumes its own trailing blanks, so no two quantifiers compete for the same spaces.
const CMD_START = String.raw`(?:(?:^|[;&|\n({!` + '`' + String.raw`]|\$\(|\b(?:do|then|else)(?=[ \t])|[ \t]-exec(?:dir)?(?=[ \t]))[ \t]*|\b(?:ba|z|da|k)?sh[ \t]+(?:-[a-z]{1,8}[ \t]+){0,3}-[a-z]{0,8}c[ \t]+['"]?)`;
const WRAPPERS = 'sudo|doas|env|timeout|nohup|time|nice|command|exec|stdbuf|xargs|busybox|watch|strace|parallel';
// A flag value never starts with -, a digit, a wrapper name or NAME=, so every token has exactly one reading.
const CMD_PREFIX = String.raw`(?:(?:${WRAPPERS})(?:[ \t]+(?:-\S{0,40}(?:[ \t]+(?!(?:${WRAPPERS})(?=[ \t]|$)|[A-Za-z_]\w{0,40}=)[^-\d\s;&|]\S{0,40})?|\d\S{0,10})){0,6}[ \t]+){0,4}(?:[A-Za-z_]\w{0,40}=\S{0,400}[ \t]+){0,8}`;
const NET_CLI = String.raw`(?:curl|wget|http|https|httpie|xh|aria2c|nc|ncat|netcat|socat|telnet|lynx|links|w3m|openssl|Invoke-WebRequest|Invoke-RestMethod|iwr|irm)`;
const CLI_POSITION_RE = new RegExp(CMD_START + CMD_PREFIX + String.raw`(?:\S{0,200}\/)?\\?(['"]?)` + NET_CLI + String.raw`\1(?=[ \t\n'"]|$)`, 'i');
// A nested shell (bash -lc "curl ...") also puts a CLI in command position.
// Raw sockets from the shell itself.
const SHELL_SOCKET_RE = /\/dev\/(?:tcp|udp)\//;
// Language HTTP clients count when an interpreter runs in the same command (python3 -c, node -e, a heredoc to python).
const INTERPRETER_RE = new RegExp(CMD_START + CMD_PREFIX + String.raw`(?:\S{0,200}\/)?(?:python\d*(?:\.\d+)?|node|deno|bun|ruby|php|perl)(?=[ \t\n]|$)`, 'i');
const LANG_CLIENT_RE = /\b(?:requests|httpx|urllib\d?(?:\.request)?|http\.client|socket|aiohttp|axios|got)\s*\.|\b(?:fetch|urlopen|file_get_contents|create_connection)\s*\(|Net::HTTP|URI\.open|\bopen-uri\b|node:https?|require\(\s*['"](?:node:)?https?['"]\s*\)|\bimport\s+(?:requests|httpx|urllib\d?|aiohttp)\b|\bfrom\s+(?:requests|httpx|urllib\d?|aiohttp)[\w.]*\s+import\b/i;

// Quoted text with a blank in it is data (a commit message, an echo, a grep pattern), so it is blanked before the
// command-position test. A quoted string after `sh -c` / `bash -lc`, or a double-quoted one holding $( or a backtick, runs and is kept.
const NESTED_SHELL_BEFORE_RE = /\b(?:ba|z|da|k)?sh[ \t]+(?:-[a-z]{1,8}[ \t]+){0,3}-[a-z]{0,8}c[ \t]+$/i;
// One left-to-right pass that tracks '...', "..." and $'...' (with backslash escapes) across newlines. Returns the
// closed quoted spans as [start, end) pairs. An unclosed quote is not a span, so its text is still read.
function quotedSpans(command) {
  const spans = [];
  let i = 0;
  while (i < command.length) {
    const c = command[i];
    if (c === '\\') { i += 2; continue; }
    if (c === '#' && (i === 0 || /[\s;&|(]/.test(command[i - 1]))) { // a comment: skip to the end of the line
      const nl = command.indexOf('\n', i);
      if (nl < 0) break;
      i = nl;
      continue;
    }
    if (c !== '"' && c !== "'") { i += 1; continue; }
    const ansi = c === "'" && command[i - 1] === '$';
    const start = ansi ? i - 1 : i;
    let j = i + 1;
    while (j < command.length && command[j] !== c) j += (command[j] === '\\' && c === '"') || (ansi && command[j] === '\\') ? 2 : 1;
    if (j >= command.length) break;
    spans.push([start, j + 1]);
    i = j + 1;
  }
  return spans;
}
function blankQuotedData(command) {
  let out = '';
  let last = 0;
  for (const [a, b] of quotedSpans(command)) {
    const m = command.slice(a, b);
    if (!/[ \t\n]/.test(m)) continue;
    if (m[0] === '"' && /\$\(|`/.test(m)) continue;
    if (NESTED_SHELL_BEFORE_RE.test(command.slice(Math.max(0, a - 64), a))) continue;
    out += command.slice(last, a) + m.replace(/[^\n]/g, ' ');
    last = b;
  }
  return out + command.slice(last);
}

function commandReachesNetwork(command) {
  const positional = blankQuotedData(command);
  if (CLI_POSITION_RE.test(positional) || SHELL_SOCKET_RE.test(command)) return true;
  return INTERPRETER_RE.test(positional) && LANG_CLIENT_RE.test(command);
}

// A value has a scheme only with `//` after it or a known scheme name, so `host:80` is read as a host.
const HAS_SCHEME_RE = /^(?:[a-z][a-z0-9+.-]*:\/\/|(?:https?|ftp|wss?|file|gopher|dict):)/i;
const headAndTail = (t) => (t.length > MAX_SCAN_CHARS ? `${t.slice(0, MAX_SCAN_CHARS)}\n${t.slice(-MAX_SCAN_CHARS)}` : t);

/** The text to inspect for this call, or null when the call cannot reach the network. */
function networkText(toolName, toolInput = {}) {
  const base = baseName(toolName);
  if (SHELL_TOOL_RE.test(base)) {
    const rawCommand = toolInput && (toolInput.command ?? toolInput.cmd);
    const flat = Array.isArray(rawCommand) ? rawCommand.join(' ') : String(rawCommand || '');
    // Past the cap, the head and the tail are both read, so padding cannot push a curl out of view.
    const command = withoutFileHeredocs(headAndTail(flat));
    return commandReachesNetwork(command) ? command : null;
  }
  if ((FETCH_TOOL_RE.test(base) && !NOT_FETCH_RE.test(base)) || /^webfetch$/i.test(base)) {
    const fields = fieldValues(toolInput);
    if (fields.length) return headAndTail(fields.map((v) => (HAS_SCHEME_RE.test(v) ? v : `http://${v}`)).join('\n'));
    try { return headAndTail(JSON.stringify(toolInput || {})); } catch { return null; }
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
  const command = toolInput && (toolInput.command ?? toolInput.cmd);
  if (typeof command === 'string') return command;
  if (Array.isArray(command)) return command.join(' ');
  try { return JSON.stringify(toolInput || {}); } catch { return ''; }
}

function isPublicName(host) {
  return /[a-z]/i.test(host) && host.includes('.') && !classifyHost(host);
}

/**
 * A metadata path or header counts when it is not inside a URL whose host is an ordinary public name
 * (docs.aws.amazon.com/.../latest/meta-data/ is documentation). A decoy public URL elsewhere in the command does not
 * hide a path sent to a variable host.
 */
function hiddenHostMetadataShape(text, hosts) {
  let stripped = text;
  const publicUrls = [...new Set(hosts.filter((h) => h.inUrl && isPublicName(h.host)).map((h) => h.url))];
  // Past 50 distinct public URLs, nothing is stripped (keeps this linear; fails toward warning).
  if (publicUrls.length <= 50) for (const url of publicUrls) stripped = stripped.split(url).join(' ');
  if (METADATA_PATH_RE.test(stripped)) return true;
  return METADATA_HEADER_RE.test(text) && !hosts.some((h) => h.inUrl && isPublicName(h.host));
}

function evaluateCloudMetadata(input = {}, env = process.env, options = {}) {
  if (String(env.THUMBGATE_METADATA_CHECK || '').trim() === '0') return null;
  const toolName = input.tool_name || input.toolName || '';
  const toolInput = input.tool_input || input.toolInput || {};
  const text = networkText(toolName, toolInput);
  if (!text) return null;
  if (options.deferToDeclarative !== false && declarativeGateMatches(headAndTail(rawCallText(toolInput)))) return null;
  const hosts = hostsInText(text);
  const findings = [];
  const seen = new Set();
  for (const h of hosts) {
    const c = classifyHost(h.host);
    if (!c) continue;
    const key = `${c.kind}\u0000${c.address || c.host}`;
    if (seen.has(key)) continue;
    seen.add(key);
    findings.push({ ...c, url: h.url });
  }
  const variants = shellVariants(text);
  const credentialPath = variants.some((v) => CREDENTIAL_PATH_RE.test(v));
  const metadataShape = variants.some((v) => hiddenHostMetadataShape(v, hosts));
  if (!findings.length && !metadataShape) return null;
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
  withoutFileHeredocs,
};
