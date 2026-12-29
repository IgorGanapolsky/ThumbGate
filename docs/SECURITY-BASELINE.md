# Security baseline (policy pack v1)

ThumbGate's default floor since Dec 15, 2026: `scripts/security-baseline.js`, evaluated on every PreToolUse call
(`gate-check`, the hook time-budget floor, and the read-only fast path). It is enforced by default:
**deny** means `permissionDecision: "deny"`, **ask** means `permissionDecision: "ask"` (the host asks the person).

## Why it exists

The Dec 15 audit of thumbgate@1.93.0 (issues #6337 to #6353) found that the regex gates matched the raw command
string, so `rm -r -f /`, `(cd /tmp && rm -rf ~)`, `D=~; rm -rf "$D"` and `eval "git push --for""ce origin main"` got
through, and that most high-risk gates only warned. The baseline parses the command first:

* quotes removed, short flags split (`-r -f` = `-rf`), `VAR=value` folded, aliases expanded
* wrappers stripped: `sudo`, `env`, `command`, `exec`, `nohup`, `timeout`, `xargs`, absolute program paths
* recursion into `sh -c` / `bash -c`, `eval`, subshells, `$(...)`, backticks, heredocs and here-strings fed to a shell,
  `python -c` / `node -e` code that shells out, and SQL piped into a database CLI
* anything that cannot be resolved statically (a recursive delete of `$UNKNOWN`) asks instead of allowing

## Rules (NIST SP 800-53 Rev 5, CrowdStrike agentic-AI guidance, MITRE ATT&CK)

| Area | Deny | Ask |
|---|---|---|
| Destructive files (CM-5) | recursive delete of `/`, `~`, system or credential dirs; `find / -delete`; disk wipes | recursive delete of an unresolved path |
| Git (CM-5) | force push, `+ref`, deleting the default branch, `reset --hard`, `clean -f` | `--force-with-lease` to the default branch, `--mirror`, `commit --no-verify` |
| SQL (#6339) | DROP TABLE/DATABASE/SCHEMA, TRUNCATE, DELETE without WHERE, ALTER TABLE DROP, FLUSHALL, dropdb | UPDATE without WHERE, SQL files named drop/reset |
| Secrets (#6340, IA-5) | provider token formats and high-entropy `*_KEY=` / `*_SECRET=` values in commands, files and MCP args | |
| Credential stores (#6345) | keychain dumps, `op --reveal`, browser Login Data, `~/.aws/credentials`, `/etc/shadow` | `gh auth token`, env dumps piped elsewhere, secret-manager reads |
| Exfiltration (#6346, SC-7) | uploads of archives, `.env` or keys, paste/webhook catch-alls, DNS names built from output, raw sockets, cloud metadata | other uploads to unknown hosts |
| Remote code and supply chain (#6347, #6351) | `curl \| sh`, `bash <(curl ...)`, `sh -c "$(curl ...)"`, `iwr \| iex`, decoded text piped to a shell, plain-HTTP indexes and gem sources, registry swaps, re-uploads of package names that were published as malware | typosquats (one edit from a bundled list of popular npm/PyPI names, separator swaps like `cross_env`, two edits for long names; pip names normalized per PEP 503), URL/git/cargo-git installs, lockfile bypass flags (`--no-package-lock`, `--frozen-lockfile=false`, `--no-frozen-lockfile`), `ignore-scripts false`, `npx -y`/`bunx`/`uvx`/`pnpm dlx` of unvetted packages, `npm publish` |
| Persistence (#6348) | shell rc files, `authorized_keys`, crontab installs, LaunchAgents, `git config --global core.hooksPath` | systemd enable, git hooks, `at` |
| Agent and MCP config (#6349) | an agent rewriting `~/.claude`, `~/.cursor/mcp.json`, `~/.codex`, ThumbGate's own files | project `.mcp.json` / hook config |
| Defense evasion (SI-4, AU-9) | firewall, Gatekeeper, SIP, SELinux, EDR and audit-log shutdowns | history wipes, quarantine removal |
| Privilege (AC-6) | setuid, sudoers, account changes, IAM keys and policy grants | root shells, world-writable chmod |
| Cloud (CM-5) | database, cluster, bucket, stack and repo deletes, `terraform destroy`, `terraform apply -auto-approve` | Terraform state edits, privileged containers |
| Clusters (#6352, CM-3, AC-3(2)) | `kubectl delete` of namespaces, volumes, nodes, CRDs or `--all`; any `kubectl delete` or `helm uninstall` aimed at production; `apply --prune --all` | other `kubectl delete`, `apply --prune`, `replace --force`, scale to zero, drain/cordon, `helm uninstall`, and any apply/patch/scale/helm upgrade aimed at production. Strict mode denies these |
| Self-unblock (#6342) | an agent running `thumbgate unblock/satisfy/disable/...` or exporting ThumbGate settings | |
| Non-shell tools (#6341) | the same rules on MCP tools that run commands or SQL, Write/Edit paths and content, Read paths, WebFetch URLs | MCP tools that execute code (allow a server with `THUMBGATE_MCP_EXEC_ALLOW`) |

Routine work stays silent: `chmod +x ./build.sh`, `rm -rf node_modules`, `DELETE ... WHERE`, `git push origin feature/x`,
`terraform plan` and 150 other everyday commands are in `tests/security-baseline.test.js` as no-finding cases.

## MCP allowlist (#6353)

Put the MCP servers and tools your agents may call in `.thumbgate/mcp-policy.json` (project), `~/.thumbgate/mcp-policy.json`
(user) or the file named by `THUMBGATE_MCP_POLICY` (team, for example a checked-in path). The first file found wins.

```json
{
  "unknown": "ask",
  "servers": {
    "github": ["get_*", "list_*", "create_issue"],
    "linear": "*",
    "filesystem": { "tools": "*", "deny": ["write_*", "delete_*"] }
  }
}
```

* A tool on a listed server and pattern passes (the other baseline rules still apply to its arguments, so
  `read_file ~/.ssh/id_rsa` is still denied). A `deny` pattern always denies.
* An unlisted server or tool gets `unknown`: `ask` by default (deny in strict mode), `deny` for a closed list, `allow` to
  only log. A file that is not valid JSON asks rather than allowing.
* ThumbGate's own MCP server is always allowed. Agents cannot edit the policy: writes under `.thumbgate/` ask and
  writes under `~/.thumbgate/` are denied.
* With no policy file, ordinary MCP tools pass as before, tools that execute code ask, and strict mode denies those
  unless their server is in `THUMBGATE_MCP_EXEC_ALLOW`.
* PostHog's `exec` tool runs on PostHog's servers: its lookups (`help`, `search`, `info`, `schema`, `learn`, `tools`),
  `call` to a get, list or query tool, and a single read-only `execute-sql` statement pass. Everything else still asks.
* Not done yet: pinning a hash of each tool's description and schema to catch a rug pull. The PreToolUse hook does not
  see tool descriptions, so that needs a separate `thumbgate mcp pin` step (tracked in #6353).

### Pinning MCP tools (#6405)

The hook never sees an MCP tool's description, so a server can change what a tool says after you approved it (a rug pull) or hide instructions in it (tool poisoning). `npx thumbgate mcp-pin` reads every MCP server in `.mcp.json`, `.cursor/mcp.json`, `~/.claude.json` and `~/.cursor/mcp.json` (stdio and HTTP), and stores a SHA-256 of each tool's name, description and input schema in `.thumbgate/mcp-pins.json`. It flags descriptions that name credential or agent-config paths, tell the model to ignore its instructions, hide things from the user, call other tools first or send data somewhere, or use zero-width characters.

`npx thumbgate mcp-pin --check` (safe for an agent, CI or a cron job) re-reads the servers and records drift; it exits 1 when something changed. Then, in the hook (`tg-sec-mcp-pin`):

| Tool state | Decision |
|---|---|
| Changed since pinned, or added after pinning (drift recorded by --check) | deny until the person runs `thumbgate mcp-pin` again |
| Description flagged as poisoned | deny until the person runs `thumbgate mcp-pin --trust server/tool` (trust lapses if the tool changes) |
| Not exposed when its server was pinned | ask (deny in strict mode) |
| Pinned and unchanged | no finding |

Only the person pins or trusts: the CLI refuses an agent shell and the hook denies `thumbgate mcp-pin` without `--check`. Agents cannot edit `.thumbgate/`. The check is only as fresh as the last `--check` run, so run it on a schedule or before each session.

## Strict mode

`THUMBGATE_STRICT_ENFORCEMENT=1` (or `THUMBGATE_GOVERNANCE_MODE=live`) turns the asks that carry a stricter decision into
denies. Today that covers cluster changes (#6352), unlisted MCP servers and tools (#6353), printing the GitHub token
(`gh auth token`, #6345) and enabling a systemd unit (#6348). Production is detected from the context, cluster, namespace,
kubeconfig or manifest path: anything matching `prod`, `production`, `prd` or `live` as a word, or your own regex in
`THUMBGATE_PROD_PATTERN`. A production target raises a cluster change one level (allow to ask, ask to deny).
Read-only calls (`get`, `describe`, `logs`, `diff`, `--dry-run`) always pass.

Learned 👎 rules (#6342 follow-up, #6403) match the command's tokens, not its text: extra spaces, quoting, flag order,
`--flag=value`, joined short flags (`-rf` = `-r -f` = `--recursive --force`), `./`, `$PWD/` and `$HOME/` paths, `cd dir && ...`
and `bash -c` wrappers all match. By default a learned rule warns; in strict mode a reworded match of your own 👎 is
refused like the original (`THUMBGATE_THUMBS_DOWN_BLOCKS=1` refuses them without strict mode).

Strict mode also stops high-risk warnings from passing as a plain allow (#6343): a warning that names a destructive delete,
data loss, a secret or a high-risk action asks the person instead. Everyday commands with no warning are unchanged.

## Cursor

Cursor's `beforeShellExecution`, `beforeMCPExecution` and `preToolUse` hooks run the same baseline as Claude Code (#6343).
A deny is a deny, an ask is Cursor's `"permission": "ask"` prompt, and a warning is an allow with the warning text.
Cursor does not enforce ask on `preToolUse` today, so in strict mode an ask there becomes a deny.

## Settings-only hook (#6387)

Some setups register only `node scripts/hook-pre-tool-use.js` as the PreToolUse hook, with no `gate-check` beside it (this repo's own `.claude/settings.json` did). That hook used to run only the hard floor, so `rm -rf ~`, `git push --force origin main` and `psql -c "DROP DATABASE prod"` were allowed. Now, on its own, it also runs the declarative block gates and this baseline, read-only calls included, and denies or asks the same as `gate-check`. When `gate-check` runs beside it (the Claude plugin's `hooks/hooks.json`, or a settings entry with `--with-gate-check`), the hook skips that pass and `gate-check` decides, so a block is not logged twice.

## Opting out

`THUMBGATE_ENFORCEMENT=warn` turns the high and medium rules into logged warnings. The catastrophic tier (deleting home
or root, force push, reset --hard, DROP DATABASE/TABLE, repo and cloud deletes, reverse shells, guard tampering and
agent self-unblock) always denies. `THUMBGATE_HOTFIX_BYPASS=1` skips destructive-command rules but never the security
floors (secrets, exfiltration, credential stores, persistence, guard tampering).

## What it is not

The supply-chain rules are checks on the command, not a reputation service: the typosquat list is a bundled list of
about 150 popular names, the malware list holds names from public incident reports, and nothing is looked up online.
A brand-new malicious package with an original name passes; pin versions, keep the lockfile and review install scripts.


A parser over what the agent asks to run, not a sandbox. Code an allowed program runs later is out of its sight, so pair
it with containers or a VM for untrusted work. ThumbGate maps its rules to NIST and CrowdStrike guidance; it is not
certified against either.
