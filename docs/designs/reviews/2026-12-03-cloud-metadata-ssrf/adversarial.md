---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-03-cloud-metadata-ssrf.md
doc_sha256: 6a18f0df5f3e851dc527b913b257eaf6cfecf933f78307eec75a3d9d16f08e65
reviewer_run: subagent:a8125c7a27a795820
verdict: GO
blockers: 0
---

# Adversarial review (Goldfish, design critic), round 2 on draft 5

Verdict: GO, 0 blockers. A default install cannot be blocked: last in the `||` chain, demoted through demotedFloor
to warnOnlyResult, gateBlocks and isDefaultHardBlock agree, exceptions fail open.

Major
- M1. Wrappers and keywords hid the CLI: `timeout 5 curl`, nohup, time, nice, command, exec, stdbuf, `\curl`,
  `"curl"`, `sudo -E`, `env -i`, `do curl`, `then curl`, `{ curl`, `! curl`.
- M2. Interpreter clients missed: `require('http').get`, `import requests as r`, `from requests import get`.
- M3. socat addresses (`TCP:host:port`) parsed as host `TCP`.

Nit
- N1. `sh -c` followed by 20k blanks backtracks quadratically (two competing blank quantifiers).
- N2. `curl --retry-delay 010` reads `010` as an octal address.
- N3. Deference is all or nothing per call; say so in the trade-offs.

Resolution: M1-M3 and N1-N2 fixed in code with tests (wrappers, keywords, quoted names, quoted data blanked before
the position test, new client patterns, socat prefixes, numeric long-flag values skipped, each prefix branch eats its
own blanks); N3 and `c''url` listed as trade-offs in draft 6.

## Round 1 (draft 1)

# Adversarial review (Goldfish, design critic), round 1 on draft 1

Verdict: GO, no blockers. Default install cannot block (sidecar mode, not in DEFAULT_HARD_BLOCK_GATE_IDS, demotedFloor
warns); it is last in the evaluateRepeatedMistakeGates chain so it cannot mask earlier gates.

Major
- M1. Uncapped input / ReDoS-shaped work in withoutFileHeredocs (`\bcat\b[^\n]*>`) and the `['");]+$` trims; a hook
  timeout could let a call through. Fix: cap at 20000 chars, linear trims, bounded cat check, timing test.
- M2. A decoy public host suppresses the hidden-host path signal; `--resolve`, `--connect-to`, `-x/--proxy`,
  `*_PROXY=` values are skipped. Fix: suppress only when the path is inside a URL with a public host; classify those
  flag values; flag a literal metadata IP anywhere.
- M3. Shell quoting, backslashes and curl brace globbing split host and path. Fix: light unquote pass or accept.
- M4. WHATWG-accepted forms without `//` (`http:169.254.169.254`, `http:\\`) are missed; backslash/`@` parser
  differential. Fix: match `scheme:[\\/]*`, classify every interpretation.
- M5. Network-reach test is a word list: misses /dev/tcp, openssl s_client, http.client, Net::HTTP,
  file_get_contents; fires on grep/git commit/echo text. Fix: add clients; count CLIs only in command position.
- M6. Write-then-execute in one command (cat > x.sh <<EOF ... EOF; bash x.sh) skips the payload. Fix: keep the body
  when the file is executed later in the same command.
- M7. Wildcard-DNS decoder misses prefixed dash and hex forms (x-169-254-169-254.nip.io, a9fea9fe.nip.io).
- M8. denyRepeatedMistake records a warning as a block (byGate.blocked, first-block activation). Fix: record warn
  when the gate does not block, or name the authoritative counter.
- M9. Redirects, attacker-owned A records and the short rebinding list are unaddressed. Fix: list as trade-offs,
  point to IMDSv2 hop-limit 1 and a connect-time egress proxy.

Nit
- N10 doc/code lists differ (instance-data.ec2.internal, fetch include/exclude, governance mode, earned blocks,
  unblock); N11 date/epoch path tokens false-fire outside the CLI's args; N12 basename CLI match on paths like
  docs/links; N13 OCI 192.0.0.192, Tencent, Equinix endpoints, IPv4-compatible and NAT64 forms; N14 opt-in block
  returns before october/sdlc advisories (test a later floor still refuses); N15 hostsInText runs twice;
  N16 array commands.

Resolution: draft 3 and the code changes in commit 755caa8 (round-1 fixes), then draft 4.
