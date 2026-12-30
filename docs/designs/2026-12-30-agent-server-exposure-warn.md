# Warn when an agent starts a tool server that other machines can reach

## Problem

Two Dec 2026 advisories describe agent and tool servers that listen on every network interface with no login, started with a plain command:

1. UI-TARS MCP, CVE-2026-81735, CVSS 10.0, actively exploited, with an unpatched DNS-rebinding bug (https://pluto.security/blog/cvss-10-in-bytedance/). The page's own example is `npx @agent-infra/mcp-server-commands --port 8089`. Without `--host` the released package binds every interface.
2. Aegra, CVE-2026-160625 (GHSA-9cj3-3rqf-79m3): `aegra dev` on aegra-cli 0.14.0 and earlier copies a `.env.example` that sets `HOST=0.0.0.0` and `AUTH_TYPE=noop` (https://cve.now/CVE-2026-160625).

The daily threat check probed installed release 1.107.2 (`install.sh`, clean folder, `gate-check`): an MCP server with `--port` and `aegra dev` were silently allowed. On current `main` (a157650) the same probe, run through `node bin/cli.js gate-check` with a fresh `HOME` per case, gave `{}` (no decision, no warning) for `npx @agent-infra/mcp-server-commands --port 8089`, `aegra dev`, `mcp-server-browser --port 9000` and the other positive cases listed below. `npx -y ...` and `uvx ...` forms already get an `ask` from the security baseline (unknown package), which is a separate layer.

This change adds one warning. A warning adds a line the agent sees and is counted in the gate stats (`byGate.<id>.warned`). It never blocks or asks in any mode: its message contains none of the words that make strict mode ask (`strictWarningsAsk` in `scripts/gate-check-core.js` matches `destructive_delete|data_loss|data-loss|secret|high_risk_action|warehouse-catalog-delete|db-raw-sql-no-migration` in the note). No existing decision changes.

## Terms

- Gate: one rule in `config/gates/default.json` with a tool filter (`toolNames`), a regex (`pattern`) and an `action`. `layer` and `severity` are labels; they do not change the decision.
- Actions: `block` (reported by `gate-check` as `deny`), `warn` (the call runs, the agent sees a message), `log` (recorded only), `ask` (a person must approve).
- Declarative layer: the gates in `default.json`, tried in file order after a few earlier checks (catastrophic gates such as `force-push`, proven lessons and a person's own `hardDeny` gates come first); the first gate that matches with `warn` or `block` ends the loop (`log` and `ask` do not). The security baseline (`scripts/security-baseline.js`, rules named `tg-sec-*`) is a separate layer with ask and deny decisions only. `gate-check` runs both.
- `gate-check`: `node bin/cli.js gate-check` (installed: `thumbgate gate-check`) reads `{"tool_name","tool_input"}` JSON on stdin and prints the decision.
- Protected gate-logic path: a path listed in `config/design-review-policy.json` (here `config/gates/**`); changing it needs the design review that produced this document.

## Goals and non-goals

Goals: a visible signal when a Bash command starts one of two server kinds on a non-loopback address; no new block or ask in any mode; a noise bar someone can measure.

Non-goals: covering every server (`python -m http.server`, `npm run dev -- --host`, `ssh -R`, `docker run -p`), reading `.env` files, checking whether an already-running server is exposed, DNS rebinding, and changing any existing deny or ask decision. The scope is the two server commands named in the advisories.

## Proposed design

One declarative gate appended at the END of the `gates` array in `config/gates/default.json`, after the instruction-file gate, which itself follows the last block gate. Warn gates are first-match-wins, so a warn placed before a block gate would swallow that block; appending after every shipped block gate keeps those blocks first.

```json
{
  "id": "agent-server-network-exposed",
  "layer": "Execution",
  "toolNames": ["Bash"],
  "pattern": "<see config/gates/default.json; summarised below>",
  "action": "warn",
  "message": "This starts a tool server that other machines on the network may be able to reach, often with no login. Bind it to 127.0.0.1 (--host 127.0.0.1, or HOST=127.0.0.1 for aegra) or use stdio, and confirm you were asked to start it.",
  "severity": "medium"
}
```

The pattern is a JavaScript regular expression, anchored at the start of a command or after `;`, `&`, `|`, `(`, `{`, with up to four leading wrappers (`NAME=value`, `sudo`, `env`, `command`, `nohup`, `time`). Then one of two alternatives:

- `aegra dev` (word-bounded).
- An MCP server: an optional launcher (`npx`, `bunx`, `uvx`, `pnpm dlx`, `yarn dlx`, with up to four flags), then a command word that contains `mcp`, then up to eight more words, then `--port`. A negative lookahead at the start of this alternative rejects the command when the same segment (up to `;`, `&`, `|` or a newline, 300 characters) has `--host` or `--host=` followed by `127.0.0.1`, `localhost` or `::1`. All repetition is bounded so the match is linear per start position.

| Matches | Does not match |
| --- | --- |
| `npx @agent-infra/mcp-server-commands --port 8089` (also with `-y`, `--host 0.0.0.0`, `--port=8089`, after `cd x &&` or `sudo`), `mcp-server-browser --port 9000`, `uvx some-mcp-server --port 9000`, `aegra dev`, `aegra dev --port 2026`, `HOST=0.0.0.0 aegra dev` | the same MCP command without `--port` (stdio), or with `--host 127.0.0.1` / `localhost` / `::1`; `aegra --help`, `aegra init`, `pip install aegra-cli`; `echo aegra dev`, `git commit -m 'aegra dev docs'`, `rg 'mcp --port' docs` (the phrase follows a quote or another command); `npm run dev -- --port 3000`; `claude mcp list` |

The engine builds several strings per call (the command and inner commands of `sh -c`, via `buildMatchSurfaces` in `scripts/gates-engine.js`) and tests the pattern against each; `toolNames` limits the gate to Bash.

Accepted effects:

1. A warn returns before the post-loop checks (memory guard, workflow sentinel, broker receipt). For these two commands the person gets the warning instead of, say, a memory-guard deny. No test pins the skipped checks.
2. Earlier warn gates win. A command that also matches an earlier gate (for example `deny-network-egress`) shows that gate's message, and weekly counts of this gate undercount those forms.
3. Learned shadowing. Gates earned from thumbs-down and a person's extra gates load after `default.json`, so with `THUMBGATE_THUMBS_DOWN_BLOCKS=1` a learned block on exactly one of these two commands would be shadowed by this warn in the `gate-check` path. The settings-only hook floor (`evaluateDeclarativeBlocks`) skips warn gates and still enforces it. This needs someone to have earned a block on `aegra dev` or an MCP `--port` command by repeated thumbs-down, which is rare, and the gate is narrow on purpose to keep that window small. The general fix (a warn must not end the loop when a later block matches) changes first-match semantics for every warn gate and is a separate design; it also removes the same limit from `agent-instruction-file-write`.
4. The baseline's `ask` for unknown `npx -y` / `uvx` packages still wins for those forms; the warning is then not what the person sees. The gate id is still not guaranteed in the output.

Warning display: only the first warning per gate per session is shown (`scripts/warn-budget.js`) and at most 8 per session; the stats counter increments for every match. The message is advice to the agent, not a control a manipulated agent must obey, so this is a signal and a log, not protection.

Known limits, accepted: servers started another way (any other command, a script, a Makefile target, `docker compose`) are not warned; an MCP command whose name has no `mcp` is not matched; `--host` given as `-H` or through an environment variable other than the `HOST=` wrapper is not read, so `HOST=127.0.0.1 aegra dev` still warns (the lookahead only reads `--host` on the MCP alternative); `--host 127.0.0.1` anywhere in the same segment silences the MCP form even if the real bind is set elsewhere; a command word that merely contains `mcp` (`gmcp-tool --port 1`) warns; the phrase `aegra dev` after `then` or `do` is not matched (only the five start characters above are).

Noise bar and rollback (manual, not automated; the scheduled run is not a repository file, so if it stops the count stops and the gate simply stays on): the stats file keeps cumulative counters per gate and per project (`byProject[<project>].byGate[<id>].warned`). The scheduled run "ThumbGate: threat and default-block check (daily)" (created outside this repository) writes that day's count to `/mnt/project-files/security/threat-log.md`; weekly values are differences between daily lines. "Active project" means a project key that recorded at least one gate evaluation that week. The review trigger is any single active project with more than 5 warnings of this gate in a week. The number 5 is a guess with no measured baseline. The first review is a fixed date, 2 weeks after the release that contains this change, whether or not the trigger fired. A trigger alone starts the review; the downgrade needs a trigger and the repository owner, in the chat of the project thread that owns this work, calling the hits harmless. On both, the owner agent (the Claude session that owns this repository's backlog) opens a one-line PR changing `action` to `log`; normal PR review applies. Promotion to `ask` needs a separate design.

## Alternatives

- `log` only: the agent sees nothing, which defeats the purpose. Rejected; kept as the rollback target.
- `ask` for these commands: higher protection, but the day's critiques were about false blocks and local development servers are routine. Rejected for the first rollout.
- A broader "any `--port` / `--host 0.0.0.0` server" gate: far more false hits (dev servers, test runners). Rejected; revisit with the noise data.
- Block when `HOST=0.0.0.0` is in `.env`: needs file reads in a gate; not available in the declarative layer.

## Files

1. `config/gates/default.json` (protected gate-logic path): append the gate at the end of the array.
2. `config/risk-taxonomy.json`: map the gate to `privilege-escalation` (a test requires every default gate to map to exactly one risk).
3. `tests/warn-gates-instruction-files-secrets.test.js` (existing file, kept under its name so the `test:security-baseline` entry stays): adds the cases above through `evaluateGates` (declarative layer, temporary `HOME`), a test that the last two gate ids are the instruction-file gate and this one, deny checks that stay unchanged, and timing checks (under 200 ms) for both patterns on adversarial input (long `;` runs, repeated `a=`, repeated `mcp `, long flag runs, a 100 KB command word).
4. `.changeset/agent-server-exposure-warn.md`: patch (adds one warning, changes no decision).

Verification, in order. (1) Before merge: `npm run test:security-baseline` and `node --test tests/risk-taxonomy.test.js`. The same positive and negative probe run through the real `gate-check` CLI path on a PR build (21 cases, fresh `HOME` each) before merge. (2) After merge and the next release: install that release with `curl -fsSL -o thumbgate-install.sh https://thumbgate.ai/install.sh && sh thumbgate-install.sh --version <release>` in a project initialised by `thumbgate init --agent claude-code`, then pipe the cases as JSON to `thumbgate gate-check`: the positive cases name `agent-server-network-exposed` (the `-y` and `uvx` cases may show the baseline's ask as the decision), the negatives do not. This is a `gate-check` run, not a live-agent run, and the report will say so.
