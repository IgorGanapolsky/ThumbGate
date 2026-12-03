# Cloud metadata and disguised-address check (`cloud-metadata-ssrf`)

Status: draft. Author: Claude (Elephant), 2026-12-03. Area: gate logic (`scripts/gates-engine.js`, new `scripts/cloud-metadata-check.js`).

## Problem

On 2 Dec 2026 Perplexity published how it handled an autonomous AI attacker
(https://www.perplexity.ai/hub/blog/how-perplexity-defended-against-an-autonomous-ai-attacker). The attacker's
workers were CLI coding agents with shell, network and headless-browser access. Their main technique was server-side
request forgery aimed at cloud metadata (169.254.169.254 and similar addresses), to get instance-role credentials.
To get past URL filters they rewrote the address as a decimal or hex number, used malformed URLs and redirects, and
used DNS-rebinding names. Perplexity's fix was to resolve each hostname and check the destination at connection time.

ThumbGate sits in front of a coding agent's tool calls. If that agent is hijacked by a prompt injection, or is simply
over-eager, a call like `curl http://2852039166/latest/meta-data/iam/security-credentials/` runs today with no
specific signal. The existing `deny-network-egress` warning fires on every curl, so it carries no information.
`scripts/agent-egress-policy.js` has a private-range list. Nothing in the PreToolUse path calls it, it does not decode
bare numeric hosts, and it treats all RFC1918 traffic as bad, which would be noisy for local development.

## Goals and non-goals

Goals:
- Give a specific, decoded warning when a call that reaches the network targets cloud metadata, link-local space, a
  disguised IP form, or a DNS-rebinding name. The warning names the decoded address.
- Warn-only by default (law 12). Block when `THUMBGATE_STRICT_ENFORCEMENT=1` or
  `THUMBGATE_HARD_BLOCK_GATES=cloud-metadata-ssrf` is set. Turn it off with `THUMBGATE_METADATA_CHECK=0`.
- Keep ordinary development quiet: localhost, RFC1918, plain dotted quads, `nip.io` for local IPs, docs URLs.

Non-goals:
- DNS resolution at hook time. That would be slow and would leak names, and it cannot see rebinding anyway, because
  rebinding happens between check time and use time.
- Checking code that the agent writes. Only calls that reach the network are judged.
- Wiring or changing `agent-egress-policy.js`.

## Proposed design

`scripts/cloud-metadata-check.js` exports `evaluateCloudMetadata(input, env)`. It returns null or a deny-shaped
finding `{ decision: 'deny', gate: 'cloud-metadata-ssrf', severity, kind, credentialPath, findings, message }`.

Which calls are judged (`networkText`):
- Shell tools (`Bash`, `run_terminal_cmd`, ...) whose command contains a network CLI or HTTP client (curl, wget, nc,
  httpie, xh, Invoke-WebRequest, `requests.`, `fetch(`, ...). Heredoc bodies written to a file (`cat > f <<EOF`,
  `tee f <<EOF`) are removed first. A heredoc fed to an interpreter (`python3 - <<EOF`) runs, so it stays.
- Fetch-style tools (`WebFetch`, MCP `fetch`/`http`/`request`/`browse`/`url` tools, but not create, update, comment,
  post or pull-request tools). These are judged by their `url`, `uri`, `href`, `endpoint`, `target`, `link`,
  `address` or `host` fields.

Which hosts are found (`hostsInText`): every `scheme://authority`. For http, https, ws and ftp, it also takes the
hostname the WHATWG URL parser would connect to, which covers percent-encoding, numeric forms and IPv6 compression.
It also takes the first scheme-less destination after a network CLI (flags and flag values skipped), and any
`host/path` token.

How a host is classified (`classifyHost`), after percent-decoding:
- metadata: 169.254.169.254, 169.254.170.2, 169.254.170.23, 100.100.100.200, 168.63.129.16, fd00:ec2::254,
  fd00:ec2::23, metadata.google.internal, metadata.goog, `metadata`, instance-data;
- link-local: any other 169.254.0.0/16 or fe80::/10 address;
- encoded-ip: hex or octal parts, or a single number of 2^24 or more. IPv4-mapped IPv6 is decoded and judged as the
  IPv4 address. Short decimal forms such as 1.2.3 and port numbers are not flagged;
- dns-rebinding: rbndr.us, 1u.ms, rebind.network, rebind.it;
- wildcard DNS (nip.io, sslip.io, xip.io, traefik.me, localtest.me): flagged only when the embedded address is
  metadata or link-local.

A metadata path or header (`/latest/meta-data`, `/computeMetadata/v1`, `Metadata-Flavor: Google`,
`$AWS_CONTAINER_CREDENTIALS_RELATIVE_URI`, ...) also fires when no public hostname is present, because the host is
likely hidden in a variable. Credential paths, metadata hosts and rebinding names are high severity. Everything else
is medium.

Engine wiring: `evaluateCloudMetadataGate(view)` in `scripts/gates-engine.js` is added at the end of
`evaluateRepeatedMistakeGates`, the same way as `mabl-failure-honesty`. The hard floor's `refuses()` then passes the
finding through `demotedFloor`. The result is a counted warning (`warnOnlyResult`, gate-stats `warnOnly`) unless
`gateBlocks('cloud-metadata-ssrf')` is true. Any exception returns null.

## Alternatives considered

- Wire `agent-egress-policy.evaluateBashEgress` into the hook. It fails closed on any unresolved network command and
  denies all private ranges. Too noisy for the warn-only bar, and it still misses bare numeric hosts.
- Add regexes to `config/gates/default.json`. Regexes cannot decode 0xa9fea9fe or percent-encoding reliably, and the
  declarative gates cannot express "flag a wildcard-DNS host only when the embedded IP is link-local".
- Resolve DNS at hook time. Rejected above.

## Accepted trade-offs

- Someone running diagnostics on their own cloud instance gets a warning. That is acceptable because it is
  warn-only, and the message says to carry on if the call is deliberate.
- Commands that build the URL at runtime (`curl "$(printf ...)"`) are not decoded. This is a signal, not a sandbox.
  The opt-in block and an egress proxy cover more.

## Files

- `scripts/cloud-metadata-check.js` (new).
- `scripts/gates-engine.js`: `evaluateCloudMetadataGate`, added to `evaluateRepeatedMistakeGates`.
- `tests/cloud-metadata-check.test.js` (new).
- `package.json`: `files` and `test:feedback-reward`.
- `tests/package-boundary.test.js`, `tests/public-bundle-ratchet.test.js`, `tests/public-core-boundary.test.js`:
  ceilings +1 file, +20 KB.
- `.changeset/cloud-metadata-ssrf.md` (new).

## Detailed Implementation Plan

1. Module as above, using Node builtins only (`URL`).
2. Engine wiring as above, wrapped in try/catch.
3. Tests:
   - decoding parity with `new URL()` for the decimal, hex, octal and short forms;
   - mapped IPv6;
   - metadata, credential, rebinding and wildcard cases fire at the stated severity;
   - percent-encoded and uncompressed IPv6 hosts fire;
   - heredoc-to-file is quiet, and a heredoc to an interpreter fires;
   - localhost, RFC1918, docs URLs, `nc -l 8080`, version numbers, `echo` of an address, Write tool and PR-comment
     tools are quiet;
   - the off switch;
   - the engine warns by default and denies with `THUMBGATE_HARD_BLOCK_GATES`.
4. Package and boundary bumps, plus the changeset.

## Rollout

Ships warn-only in the next npm minor. Fire counts go to gate-stats `byGate['cloud-metadata-ssrf'].warnOnly`. It only
becomes a default block if the measured false-fire rate is low (law 12).
