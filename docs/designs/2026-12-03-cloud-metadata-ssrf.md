# Cloud metadata and disguised-address check (`cloud-metadata-ssrf`)

Status: draft 14 (code lands with this revision; design-only PR #5657 carried draft 4). Author: Claude (the Elephant: the author with full context; reviewers are fresh "Goldfish" sessions), 2026-12-03. Area: gate logic (`scripts/gates-engine.js`, new `scripts/cloud-metadata-check.js`).

## Problem

On 2 Dec 2026 Perplexity published how it handled an autonomous AI attacker
(https://www.perplexity.ai/hub/blog/how-perplexity-defended-against-an-autonomous-ai-attacker). The attacker's
workers were CLI coding agents with shell, network and headless-browser access. Their main technique was server-side
request forgery aimed at cloud metadata (169.254.169.254 and similar addresses), used to get instance-role
credentials. To get past URL filters they wrote the address as a decimal or hex number, used malformed URLs,
redirects and DNS-rebinding names. Perplexity's fix was to resolve each hostname and check the destination at
connection time.

ThumbGate runs as a PreToolUse hook in front of a coding agent's tool calls. A hijacked agent (for example by a
prompt injection), or an over-eager one, can run `curl http://169.254.43518/latest/meta-data/iam/security-credentials/`.
That is 169.254.169.254 written in a short form, and nothing names it today. Today's coverage:
- The declarative default gate `sandbox-cloud-identity-read` (`config/gates/default.json`) matches literal spellings:
  169.254.169.254, 169.254.170.2, fd00:ec2::254, metadata.google.internal, 100.100.100.200. PR #5656 (merged 3 Dec)
  added a fixed list of encoded spellings: a9fea9fe / 0xa9fea9fe, a9feaa02, 2852039166, 2852039170,
  0xa9.0xfe.0xa9.0xfe, 0251.0376.0251.0376, `a9fe:a9fe`, `a9fe:aa02`, 169-254-169-254 and 169-254-170-2.
- A literal list cannot cover every encoding. Short forms (169.254.43518), percent-encoding (%31%36%39.254.169.254),
  uncompressed IPv6 (fd00:ec2:0:0:0:0:0:254), other providers' endpoints (Azure WireServer 168.63.129.16, EKS Pod
  Identity 169.254.170.23 over IPv6, `metadata.goog`), the rest of link-local space, credential paths behind a
  variable host, and fetch tools all go unnamed.
- `deny-network-egress` warns on every curl, so it carries no information.
- `scripts/agent-egress-policy.js` has a private-range list, but nothing in the hook path calls it.

## Goals and non-goals

Goals:
- Decode the destination of a network call the way a URL parser would, and warn when the decoded host is cloud
  metadata, link-local, a disguised IP, or a DNS-rebinding name. The warning names the decoded address.
- No double warnings: when `sandbox-cloud-identity-read`'s pattern matches the raw call, that gate speaks and this
  check stays quiet. This check covers what a literal pattern cannot. The exception: when this gate is set to block
  (`gateBlocks('cloud-metadata-ssrf')`), it does not hand off, so an opted-in block applies to literal addresses too
  and is never weakened to the declarative gate's warning.
- Warn-only by default. (Project rule "law 12": a new gate ships warn-only or opt-in, and becomes a default block only
  after its fire log shows few false positives.)
- Keep ordinary development quiet. See "What stays quiet".

Non-goals:
- DNS resolution at hook time. It is slow, it leaks names, and it cannot see rebinding, which happens between check
  time and use time.
- Checking code the agent writes. Only calls that reach the network are judged.
- Headless-browser navigation tools (Playwright `navigate`, `browser_*`). Their URL field is judged only when the tool
  name matches the fetch rule below. A dedicated browser rule is a follow-up.
- Wiring or changing `agent-egress-policy.js`. PR #5656 covered that side.

## Proposed design

### What the agent sees

Default (warn), in the hook's `additionalContext`. On a curl the agent usually sees this message prefixed with
`[cloud-metadata-ssrf]` and joined to `deny-network-egress`'s generic warning on the same line, as below:

```
[GATE:deny-network-egress] WARNING: Potential unauthorized network egress detected. [cloud-metadata-ssrf] This call asks a cloud metadata service for credentials. The address is disguised
(169.254.43518 decodes to 169.254.169.254), a common way to slip past URL filters. Autonomous attackers use this to
lift instance-role credentials (Perplexity, Dec 2026). If you are checking your own instance on purpose, carry on;
otherwise stop and say why the agent needs it. (warn-only until this gate's false-fire rate is measured;
THUMBGATE_STRICT_ENFORCEMENT=1 blocks.)
```

Blocking (opted in): the same text as the deny reason, `[GATE:cloud-metadata-ssrf] ...`. Recovery: because this
gate is not a default hard block, the person can lift it for a while with
`npx thumbgate unblock cloud-metadata-ssrf --reason "<why>" --ttl 1h`. That is the existing audited admin override in
`scripts/admin-override.js`.

The warning is shown by the `thumbgate gate-check` hook that `thumbgate init` installs. The Claude Code plugin hook
(`hooks/hooks.json`, `scripts/hook-pre-tool-use.js`) forwards only hard-floor denies today, so there the default
warning is counted but not shown, and a literal address handed to the declarative gate gets no warning at all. Showing
hard-floor advisories in the plugin hook is follow-up work. The agent reads `additionalContext` before the call runs (Claude Code passes it to the model; the person may see
nothing unless their host displays hook output). The operator sees gate-stats
(`byGate['cloud-metadata-ssrf'].warnOnly`) and the audit trail.

### Configuration

Environment variables of the hook process:
- `THUMBGATE_METADATA_CHECK=0` turns the check off. It wins over everything: an off check produces no finding to block.
- `THUMBGATE_HARD_BLOCK_GATES=cloud-metadata-ssrf` makes it block. This is a comma-separated list, and a trailing `*`
  matches a prefix.
- Strict mode (`THUMBGATE_STRICT_ENFORCEMENT=1` or `THUMBGATE_GOVERNANCE_MODE=live`) also makes it block, like every
  other demoted gate. So does an earned block (the engine's existing rule for gates the person keeps thumbing down).
  All of these are the one existing function `gateBlocks(id)`; this design adds no new switch.
- An owner override (`npx thumbgate unblock cloud-metadata-ssrf ...`) wins over all of the above for its TTL.

### Which calls are judged (`networkText`)

Input is capped at 20,000 characters (past the cap, the first and last 20,000 are read, plus an 800-character window
around each of the first and last 50 client words in between, for shell and fetch tools alike; the rest of the middle is not read, so 100+ decoy words or a host 400+ characters from its client word stay hidden), and every scan below is a single linear pass, so a hostile command cannot
stall the hook (a hook timeout would let the call through). An array-form command (`["bash","-lc","..."]`) is joined
with spaces first.

- A shell tool (base tool name, meaning the part after the last `__`, so `mcp__x__bash` counts as `bash`: `bash`, `shell`, `run_terminal_cmd`, `terminal`, `exec`, `command`, `run_command` or
  `execute_command`) whose command reaches the network (`commandReachesNetwork`). That is true when any of these holds:
  - a network CLI sits in command position: at the start, after `;`, `&`, `|`, a newline, `(`, `{`, `!`, a backtick,
    `$(` or a `do`/`then`/`else` keyword, or at the start of a nested `sh/bash/zsh -c "..."`. Wrappers may come first
    (sudo, doas, env, timeout, nohup, time, nice, command, exec, stdbuf, xargs, busybox, watch, strace, parallel, up to
    four, each with up to six flags and numbers), as may `VAR=value` prefixes and `find -exec`. The CLI name may be written `\curl`,
    `"curl"` or `'curl'`. Quoted text that contains a blank is data (a commit message, an echo, a grep pattern) and is
    blanked before this test, unless it follows `sh -c` or is double-quoted with `$(` or a backtick. Quotes are found by
    one left-to-right pass that knows `'...'`, `"..."`, `$'...'`, backslash escapes and `#` comments across newlines;
    an unclosed quote is read as code. Wrapper flags may take one value that does not start with `-`, a digit, a wrapper name or `NAME=`
    (`sudo -u root`, `xargs -I {}`, `timeout -s KILL 5`), so each token has one reading and the match stays linear. The CLIs are curl,
    wget, http/https/httpie/xh, aria2c, nc/ncat/netcat, socat, telnet, lynx/links/w3m, openssl,
    Invoke-WebRequest/Invoke-RestMethod/iwr/irm. A CLI name that only appears as text (`grep "curl
    ..."`, `git commit -m "curl ..."`, `echo 'curl ...'`, a path like `docs/links`) does not count;
  - bash's own sockets, `/dev/tcp/HOST/PORT` or `/dev/udp/...`;
  - an interpreter (python, node, deno, bun, ruby, php, perl) in command position together with a language HTTP client
    in the same command (`requests.`, `httpx.`, `urllib.`, `http.client`, `socket.`, `aiohttp.`, `axios.`, `got.`,
    `fetch(`, `urlopen(`, `file_get_contents(`, `create_connection(`, `Net::HTTP`, `URI.open`, `open-uri`,
    `node:http(s)`, `require('http')`/`require('https')`, `import requests|httpx|urllib|aiohttp` and
    `from requests... import`). The dotted names count only with their dot (`http.client.`, not the bare words).
- Heredoc bodies written to a file (`cat > f <<EOF`, `tee f <<EOF`; only the part of the line holding `<<` counts,
  so `python3 - <<EOF | tee log` feeds python) are removed first, unless that file is used again
  later in the same command (`cat > p.sh <<EOF ... EOF; bash p.sh`), or later text holds a glob, `source`, `. f` or a
  `>(...)` process substitution, because then the body may run. After 50 heredocs written to files, the rest are read (this keeps
  the pass linear and fails toward warning). A heredoc fed to an
  interpreter (`python3 - <<EOF`, `bash <<EOF`) runs, so it stays.
- Once a command passes the network test, the whole command is read for destinations, including heredoc bodies,
  other parts of a `;` or `&&` chain and variable assignments. Splitting it into parts was tried in review and
  dropped: every split rule lost the address in some form (a quote spanning lines, a heredoc fed to `xargs curl`, a
  file written by `echo` and read by `curl -K`). A double-quoted string that holds `$(` or a backtick is not treated
  as data, because it runs a command (`TOKEN="$(curl -X PUT http://...)"`, the usual IMDSv2 snippet).
- `WebFetch`, or a tool whose base name contains fetch, http, request, browse, navigate, scrape, crawl, curl, url,
  webget or download, as long as it does not contain create, update, edit, write, comment, post, send, reply, delete,
  merge, review, issue or pull_request as a separate word (split on `_`, `.` or `-`; a camelCase `createX` is not
  split, so it is judged). These are judged by their `url`, `uri`, `href`, `endpoint`, `target`, `link`,
  `address` or `host` string fields (a value with no scheme is read as `http://<value>`; a scheme needs `//` or a known name such as
  `http:`, so `metadata.goog:80` is a host), or the whole input when none
  is present.
- Everything else (Write, Edit, Read, ...) is not judged.

### How hosts are found and classified

Hosts are read from the command as written and from one shell-unquoted copy (quotes and backslashes removed, curl's
`{a}` brace groups expanded), so `169.2''54.169.254` and `1\69.254.169.254` are read as the address the shell passes on.
`hostsInText` runs once per copy and its findings are deduplicated.

Hosts found (`hostsInText`):
- every `scheme://authority` for any scheme, and for http, https, ws, wss and ftp also the WHATWG forms without `//`
  (`http:169.254.169.254`, `http:\\169.254.169.254`). Both readings of the authority are classified: the raw host after
  the last `@`, and the hostname `new URL()` would connect to. That covers parser differentials such as
  `http://a.com\@169.254.169.254`;
- the value of curl's routing flags `--resolve`, `--connect-to`, `-x/--proxy`, `--preproxy` and `--socks4/5`
  (separate, or attached as `-x169.254.43518:80` and `--proxy=...`), of
  openssl's `-connect`, and of `http_proxy=`, `https_proxy=`, `all_proxy=`, `ftp_proxy=` and bare `proxy=`
  assignments (any case), because those decide where the connection really goes. `NO_PROXY` lists hosts that skip the
  proxy, so it is not read;
- the host in a `/dev/tcp/HOST/PORT` socket path, and in a socat address (`TCP:host:port`, `TCP4:`, `UDP:`,
  `OPENSSL:`, `SSL:`);
- after a network CLI has been seen (the same CLI list as above, PowerShell's and openssl included): the first token that is not a flag or a flag value, and any token containing `/`
  whose part before the first `/` looks like a host.

Every host is percent-decoded, then decoded as an address, then classified. The decoded address decides the kind:

| Kind | Example | Severity | Default |
| --- | --- | --- | --- |
| metadata: AWS/GCP/Azure/OCI/DigitalOcean 169.254.169.254, AWS ECS 169.254.170.2, AWS EKS Pod Identity 169.254.170.23 and fd00:ec2::23, AWS IPv6 fd00:ec2::254, Alibaba 100.100.100.200, Azure WireServer 168.63.129.16, OCI legacy 192.0.0.192, GCP metadata.google.internal / metadata.goog / `metadata`, AWS instance-data / instance-data.ec2.internal, Tencent metadata.tencentyun.com, Equinix metadata.platformequinix.com; also IPv4-mapped, IPv4-compatible and NAT64 (64:ff9b::/96) IPv6 spellings of any of these | `curl http://169.254.43518/` | high | warn |
| dns-rebinding: rbndr.us, 1u.ms, rebind.network, rebind.it (a short list of public rebinding services, not complete) | `curl http://7f000001.a9fea9fe.rbndr.us/` | high | warn |
| encoded-ip: hex or octal parts, or a single number of 2^24 or more, decoding to any other address | `curl http://2130706433:8080/` (127.0.0.1) | medium | warn |
| link-local: other 169.254.0.0/16 and fe80::/10 | `curl http://169.254.1.1/` | medium | warn |
| wildcard DNS (nip.io, sslip.io, xip.io, traefik.me, localtest.me) embedding a metadata or link-local address as dots, dashes (also behind a prefix, `x-169-254-169-254.nip.io`), 8 hex digits (`a9fea9fe.nip.io`) or sslip's dashed IPv6 | `curl http://169.254.169.254.nip.io/` | as the embedded kind | warn |
| path only: a metadata path or header that is not inside a URL with a public hostname (a dotted name with letters) | `curl "$IMDS/latest/meta-data/iam/x"` | high | warn |

A credential path (`/latest/meta-data/iam`, `/latest/api/token`, GCP service-account tokens, Azure
`/metadata/identity/oauth2/token`, ECS `/v2/credentials`, OCI identity) raises any finding to high. Severity changes
only the wording and the audit field. Whether a call blocks depends only on configuration. 2^24 is the smallest
number that is a whole address with a non-zero first byte, so ports (8080) and short counts never qualify.

### What stays quiet

- localhost, 127.0.0.1, and RFC1918 addresses written as plain dotted quads;
- `nip.io`/`sslip.io` names that embed a LAN address (10.0.0.5.nip.io);
- docs URLs: a metadata path on a public hostname (`https://docs.aws.amazon.com/.../latest/meta-data/`), because a
  public host is not a hidden one (with more than 50 distinct public URLs in one call, none are set aside, so the
  path can warn);
- version numbers (1.2.3) and ports (`nc -l 8080`), which decode as short IPv4 but are not hex, octal or 2^24+;
- `echo`, `grep`, `git commit -m` and other text that only mentions a network command or an address;
- a metadata header sent to a public host (`curl -H "Metadata: true" https://example.com/`).

### Engine wiring

The module always returns a deny-shaped finding (`decision: 'deny'`). It never decides whether to block. Fields:
- `gate`: always `cloud-metadata-ssrf`;
- `severity`;
- `kind`: the top finding's kind;
- `credentialPath`: boolean;
- `findings`: `[{ kind, host, address, encoded }]`;
- `message`.

`scripts/gates-engine.js` calls it from `evaluateCloudMetadataGate`, which `evaluateRepeatedMistakeGates` runs first when it blocks, else last.
That function is the engine's list of code-defined (not regex) checks that run on every tool call; the
`mabl-failure-honesty` reward-hacking check is wired the same way. That list runs inside the "hard floor", the checks
evaluated before the declarative gates. There `refuses()` passes each deny through `demotedFloor`. A gate outside the
default hard-block list becomes a counted warning (`warnOnlyResult`, gate-stats `warnOnly`), and the remaining floors
keep running. It stays a deny only when `gateBlocks('cloud-metadata-ssrf')` is true. An exception in the module
returns null: the check fails open, and the call goes through as if the check were absent.

Telemetry: when the gate blocks, `evaluateCloudMetadataGate` records it through `denyRepeatedMistake` (gate-stats
`blocked` plus a `deny` audit line). When it does not block, it records gate-stats `warned` instead plus a
`decision: 'warn'` audit line (`recordAuditEvent`, the same audit trail), and `warnOnlyResult` adds `warnOnly`. So a default install never counts a warning as a block, and never trips the
engine's first-block activation (the one-time switch that turns on blocking-mode prompts after a gate's first real
block). When the gate blocks it returns early from the floor, so later floor checks do not
run for that call; that is the same order every opted-in floor gate already has.

`evaluateRepeatedMistakeGates` is an `||` chain: the first check that returns a finding wins. When this gate is set to
block it runs first, so an earlier check's demoted warning (az publish, say) cannot hide its deny; in warn-only mode
it runs last, so its warning never hides an earlier check.

`deny-network-egress` fires on every network command and says only that; this check says what was decoded. When
both warn, `mergeAdvisories` joins them on one line and prefixes this check's message with `[cloud-metadata-ssrf]`, as
in the sample above. When this check is the only warning, the agent sees its message without the prefix.

## Alternatives considered

- Only extend the literal pattern (PR #5656, since merged into `sandbox-cloud-identity-read`). This is
  complementary, and both ship. A literal list cannot cover short
  forms, percent-encoding or IPv6 spellings, and it is easy to miss one.
- Wire `agent-egress-policy.evaluateBashEgress` into the hook. It fails closed on any unresolved network command and
  denies all private ranges. That is too noisy for the warn-only bar.
- Resolve DNS at hook time. Rejected under Non-goals.

## Accepted trade-offs

- Someone running diagnostics on their own cloud instance gets a high-severity warning. Under an opt-in block, that
  call is denied. The unblock command above lifts it for a while.
- Commands that build the URL at runtime (`curl "$(printf ...)"`, base64, variables set in an earlier call) are not
  decoded. This is a signal, not a sandbox.
- This is pattern matching over command text. Someone set on hiding the address can still find a spelling it misses;
  the gaps listed here are the known ones, and the connection-time fixes below are the real backstop.
- A command that runs a real network client and also mentions a metadata address as text
  (`curl https://example.com/; grep "http://169.254.43518/" f`) warns. A false warning costs less than a missed one.
- Commands run from inside another program's string (`awk 'BEGIN{system("curl ...")}'`, a script file written in
  an earlier call) are not seen. Wrappers that are covered: sudo, doas, env, timeout, nohup, time, nice, command,
  exec, stdbuf, xargs, busybox, watch, strace, parallel, `find -exec`, and `sh -c`/`bash -lc`.
- Redirects (`curl -L https://evil.example/` answering 302 to 169.254.169.254), attacker-owned names whose A record is
  a metadata address, and rebinding services outside the short list cannot be seen in the command text. Only a
  connection-time check sees them. The fixes there are outside ThumbGate: IMDSv2 with a hop limit of 1 (so a container
  cannot reach the token endpoint) and an egress proxy that checks the resolved address at connect time, which is
  what Perplexity did. The learn page says this plainly.
- The declarative gate's pattern matches raw text, so in rare cases it, not this check, will be the one to speak.
- The hand-off checks only whether `sandbox-cloud-identity-read`'s pattern matches, not whether that gate is active.
  If a person turns it off or lifts it with `thumbgate unblock`, a literal metadata address gets no warning from
  either gate. That is the person's explicit choice about the literal case; disguised spellings still warn.
- The hand-off is all or nothing per call: one literal metadata address anywhere in the raw text (even in a heredoc
  written to a file) lets the declarative gate speak for the whole command, and this check's decoded findings are not
  shown. The call still gets a warning, so this is not a bypass.
- CLI names split by quotes inside the word (`c''url`) or built at runtime are not recognized.

## Files

- `scripts/cloud-metadata-check.js` (new).
- `scripts/gates-engine.js`: `evaluateCloudMetadataGate`, run first (block) or last (warn) in `evaluateRepeatedMistakeGates`.
- `tests/cloud-metadata-check.test.js` (new).
- `package.json`: `files`, and `test:feedback-reward`, which is the npm script that runs the hook-layer unit tests.
- `tests/package-boundary.test.js`, `tests/public-bundle-ratchet.test.js`, `tests/public-core-boundary.test.js`:
  the file-count ceiling goes 796 -> 797 in all three; only `tests/package-boundary.test.js` also carries the size
  ceiling, 12.08 -> 12.12 MB (measured 12,101,783 bytes).
- `.changeset/cloud-metadata-ssrf.md` (new).

## Detailed Implementation Plan

1. Module as above, using Node builtins only (`URL`, plus a lazy `require` of `config/gates/default.json` for the
   hand-off). `evaluateCloudMetadata(input, env, { deferToDeclarative })` (default true) lets tests check decoding on
   its own.
2. Engine wiring as above, wrapped in try/catch.
3. Tests:
   - decoding parity with `new URL()` for the decimal, hex, octal and short forms;
   - mapped IPv6;
   - each kind fires at its severity;
   - percent-encoded and uncompressed IPv6 hosts fire;
   - heredoc-to-file is quiet, and a heredoc to an interpreter fires;
   - the quiet list above, including text that only mentions curl;
   - each bypass found in design review: routing flags, proxy variables, a decoy public host, quote and backslash splits,
     brace groups, `http:` without `//`, the `\@` differential, `/dev/tcp`, write-then-run heredocs, prefixed and hex
     wildcard names, IPv4-compatible IPv6, OCI 192.0.0.192;
   - array-form and nested `bash -lc` commands;
   - linear time: hostile inputs (long repeats, quotes, assignments, a 50 KB host, 500 and 2,800 public URLs,
     chained wrappers and flags, many heredocs, unclosed escaped quotes)
     each finish in under 500 ms;
   - later review findings: `openssl s_client -connect`, `iwr`/`irm`, Tencent, Equinix, NAT64, a nested `bash -lc "curl ..."`
     string, medium severity for encoded-ip and link-local, and `NO_PROXY=` staying quiet;
   - wrappers and keywords (`timeout 5 curl`, `do curl`, `{ curl`, `! curl`, `\curl`, `"curl"`), `require('http')`,
     `import requests as r`, `from requests import get`, socat `TCP:host:port`; quiet for `--retry-delay 010` and
     for quoted text holding `; curl` or `do curl`; linear time for `sh -c` plus 20k blanks and repeated wrappers;
   - telemetry: after a default-mode warning, gate-stats for `cloud-metadata-ssrf` shows `blocked: 0` and `warned`
     and `warnOnly` of at least 1 (so first-block activation, which reads `blocked`, cannot fire);
   - the off switch;
   - the hand-off: a literal address returns null, and a short form fires; opted into blocking, a literal address is
     denied by this gate;
   - Codex review findings: attached `-x`/`--proxy=` values,
     `echo URL | xargs curl` and `export HTTP_PROXY=...; curl` fire;
   - the engine warns by default and denies with `THUMBGATE_HARD_BLOCK_GATES`.
4. Package and boundary bumps, plus the changeset.

## Rollout

Ships warn-only in the next npm minor. After a week, review every `cloud-metadata-ssrf` audit line. A fire counts as
false when the call was the person's own instance diagnostics, or not a network call at all. If 20 or more fires were
reviewed and fewer than 10% were false, propose a default block in a separate, reviewed change. With fewer than 20
fires, keep it warn-only and review again each week until there are 20.

<!-- design-review
verdict: GO
doc_sha256: b5e3863fc7eaadb99bfcbf1ed44eaf9453b7f5426b7dc24f47cb7982ccb117f3
author_run: session_01XTbxEakkC7Lfmwj8CFahJ1
stamped_at: 2026-12-03T18:50:44Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-03-cloud-metadata-ssrf/comprehension.md
report_sha256 comprehension: 22d7628bbbbbdaba65251c4757d1e33c4a7b43d326942a274b95e87c83fdfb17
review adversarial: docs/designs/reviews/2026-12-03-cloud-metadata-ssrf/adversarial.md
report_sha256 adversarial: 3acded65933a29da12e0b4c82c51c645fa17f7e4793054c974875113518e6869
review readiness: docs/designs/reviews/2026-12-03-cloud-metadata-ssrf/readiness.md
report_sha256 readiness: b29608d2fa48dca616675dab19c073edc0405407faefe4cae0eb85bc365caee4
-->
