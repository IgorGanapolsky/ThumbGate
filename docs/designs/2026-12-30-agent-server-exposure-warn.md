# Warn when an agent starts a tool server that other machines can reach

## Problem

Two Dec 2026 advisories describe agent and tool servers that listen on every network interface with no login, started with a plain command:

1. UI-TARS MCP, CVE-2026-81735, CVSS 10.0, listed as actively exploited by the advisory (read on Dec 29 2026; not independently verified), with an unpatched DNS-rebinding bug (https://pluto.security/blog/cvss-10-in-bytedance/). The page's own example is `npx @agent-infra/mcp-server-commands --port 8089`. Per the advisory, without `--host` the released package binds every interface, and the same server without `--port` runs over stdio (the advisory's recommended fix; not tested here).
2. Aegra, CVE-2026-160625 (GHSA-9cj3-3rqf-79m3): `aegra dev` on aegra-cli 0.14.0 and earlier copies a `.env.example` that sets `HOST=0.0.0.0` and `AUTH_TYPE=noop` (https://cve.now/CVE-2026-160625, read Dec 29 2026). The two mechanisms differ (a missing `--host` default versus a shipped `.env` default), and one message covers both: bind to 127.0.0.1 or use stdio.

The daily threat check probed installed release 1.107.2 (`install.sh`, clean folder, `gate-check`): an MCP server with `--port` and `aegra dev` were silently allowed. On current `main` (a157650) the same probe, run through `node bin/cli.js gate-check` with a fresh `HOME` per case, gave `{}` (no decision, no warning) for `npx @agent-infra/mcp-server-commands --port 8089`, `aegra dev`, `mcp-server-browser --port 9000` and the other positive cases listed below. `npx -y ...` and `uvx ...` forms already get an `ask` from the security baseline (unknown package), which is a separate layer. The probe cases are the lists in `tests/warn-gates-instruction-files-secrets.test.js` (the test is the source of truth; the same list is run through the real `gate-check` CLI before merge).

This change adds one warning. A warning adds a line the agent sees and is counted in the gate stats (`byGate.<id>.warned`). The gate's own message never blocks or asks, and contains none of the words that make strict mode ask (`strictWarningsAsk` in `scripts/gate-check-core.js` tests the whole warning text, which also holds other context such as recurring-feedback hints, for `destructive_delete|data_loss|data-loss|secret|high_risk_action|warehouse-catalog-delete|db-raw-sql-no-migration`; so in strict mode or live governance mode a command that itself contains one of those words, for example `--secret-key`, could turn this warning into an ask. Accepted: that is strict mode's existing meaning). The decisions of shipped block gates and baseline rules do not change; the accepted exceptions are listed under Accepted effects.

## Terms

- Gate: one rule in `config/gates/default.json` with a tool filter (`toolNames`), a regex (`pattern`) and an `action`. `layer` and `severity` are labels; they do not change the decision.
- Actions: `block` (reported by `gate-check` as `deny`), `warn` (the call runs, the agent sees a message), `log` (recorded only), `ask` (a person must approve).
- Declarative layer: the gates in `default.json`, tried in file order after a few earlier checks (catastrophic gates such as `force-push`, proven lessons and a person's own `hardDeny` gates come first); the first gate that matches with `warn` or `block` ends the loop (`log` and `ask` do not). The security baseline (`scripts/security-baseline.js`, rules named `tg-sec-*`) is a separate layer with ask and deny decisions only. `gate-check` runs both.
- `gate-check`: `node bin/cli.js gate-check` (installed: `thumbgate gate-check`) reads `{"tool_name","tool_input"}` JSON on stdin and prints the decision.
- Post-loop checks: checks that run after the gate loop finds no block: the memory guard (a deny when a similar action failed earlier), the workflow sentinel (a deny when a multi-step workflow is out of order) and the broker receipt check (a brokered action must have a receipt).
- Learned gates: gates ThumbGate builds from a person's thumbs-down feedback; they load after `default.json` and only block when `THUMBGATE_THUMBS_DOWN_BLOCKS=1`. Proven lessons and a person's `hardDeny` gates load before it. Team rules and a person's other extra gates load after it.
- Settings-only hook floor: the reduced check (`evaluateDeclarativeBlocks`) that runs from a settings-file hook; it enforces block gates only and skips warn gates.
- Protected gate-logic path: a path listed in `config/design-review-policy.json` (here `config/gates/**`); changing it needs the design review that produced this document.

## Goals and non-goals

Goals: a visible signal when a Bash command starts one of two server kinds without a loopback bind; this gate itself never blocks or asks; a noise bar someone can measure.

Non-goals: covering every server (`python -m http.server`, `npm run dev -- --host`, `ssh -R`, `docker run -p`), reading `.env` files, checking whether an already-running server is exposed, DNS rebinding, and changing any existing deny or ask decision. The scope is the two server commands named in the advisories.

## Proposed design

One declarative gate appended at the END of the `gates` array in `config/gates/default.json`, after the instruction-file gate, which itself follows the last block gate. Warn gates are first-match-wins, so a warn placed before a block gate would swallow that block; appending after every shipped block gate keeps those blocks first.

```json
{
  "id": "agent-server-network-exposed",
  "layer": "Execution",
  "toolNames": ["Bash"],
  "pattern": "<verbatim in the Appendix>",
  "action": "warn",
  "message": "This starts a tool server that other machines on the network may be able to reach, often with no login. Bind it to 127.0.0.1 (--host 127.0.0.1 for an MCP server; HOST=127.0.0.1 in .env for aegra) or use stdio, and confirm you were asked to start it.",
  "severity": "medium"
}
```

The pattern is a JavaScript regular expression (verbatim in the Appendix; the file `config/gates/default.json` holds the same text). It is anchored at the start of a command or after `;`, `&`, `|`, `(`, `{` and at most 20 spaces or tabs. Right after that anchor a negative lookahead rejects the command when the same segment (no `;`, `&`, `|`, `(`, `{` or newline in between, at most 300 characters) contains `--host` (followed by `=` or one to three whitespace characters) or `HOST=`, then an optional quote, then `127.0.0.1`, `localhost` or `::1` and then whitespace, a quote, `;`, `&`, `|`, `)`, `}` or the end. Then up to four wrappers (`NAME=value`, `sudo`, `env`, `command`, `nohup`, `time`) and one of two alternatives:

- `aegra dev`, optionally under `uv run`, `poetry run` or `pipx run`, optionally with a path in front (`.venv/bin/aegra`); `dev` must end the word.
- An MCP server: an optional launcher (`npx`, `bunx`, `pnpx`, `uvx`, `pnpm dlx`, `pnpm exec`, `yarn dlx`, `npm exec`, `bun x`, `uv run`, `uv tool run`, with up to four flags), then a command word that contains `mcp`, then up to eight more words, then `--port` (the word must end there, so `--port-range` does not match).

All repetition is bounded, and the lookahead stops at the characters that start a new command, so the cost grows linearly with the number of start positions; the test times it on long runs of each start character.

| Matches | Does not match |
| --- | --- |
| `npx @agent-infra/mcp-server-commands --port 8089` (also with `-y`, `--host 0.0.0.0`, `--port=8089`, after `cd x &&` or `sudo`), `mcp-server-browser --port 9000`, `uvx some-mcp-server --port 9000`, `pnpm exec mcp-x --port 1`, `aegra dev`, `aegra dev --host 0.0.0.0`, `HOST=0.0.0.0 aegra dev`, `uv run aegra dev`, `.venv/bin/aegra dev` | the same MCP command without `--port` (stdio); any of these with `--host 127.0.0.1`, `--host localhost` or `--host ::1` (also inside parentheses or before `;`); `aegra --help`, `aegra init`, `pip install aegra-cli`, `aegra dev-container`; `--port-range`; `echo aegra dev`, `git commit -m 'aegra dev docs'`, `rg 'mcp --port' docs` (the phrase follows a quote or another command); `npm run dev -- --port 3000`; `claude mcp list` |

The engine builds several strings per call (the command and inner commands of `sh -c`, via `buildMatchSurfaces` in `scripts/gates-engine.js`) and tests the pattern against each; `toolNames` limits the gate to Bash.

Accepted effects:

1. A warn returns before the post-loop checks (defined in Terms). For these two commands the person gets the warning instead of, say, a memory-guard deny. This narrows an existing control for these commands; no test pins the skipped checks.
2. Earlier warn gates win. A command that also matches an earlier gate (for example `deny-network-egress`) shows that gate's message, and weekly counts of this gate undercount those forms.
3. Shadowing of later gates. Learned gates, team rules and a person's non-`hardDeny` extra gates load after `default.json` (see Terms), so a block of theirs on `aegra dev` or an MCP `--port` command is shadowed by this warn in the `gate-check` path: the person sees the warning, not their block. The settings-only hook floor skips warn gates and enforces only `hardDeny`, proven and thumbs-down-earned blocks, so a plain extra or team block is not rescued there either. This needs someone to have written or earned a block on exactly these commands; the gate is narrow on purpose to keep that window small. The general fix (a warn must not end the loop when a later block matches) changes first-match semantics for every warn gate and is a separate design; it also removes the same limit from `agent-instruction-file-write`.
4. The baseline's `ask` for unknown `npx -y` / `uvx` packages still wins for those forms: the person sees the ask, and the warning text may be hidden behind it (the stats counter still counts the warning).

Warning display: only the first warning per gate per session is shown (`scripts/warn-budget.js`) and at most 8 per session; the stats counter increments for every match. The message is advice to the agent, not a control a manipulated agent must obey, so this is a signal and a log, not protection.

Known limits, accepted:
- Servers started another way (any other command, a script, a Makefile target, `docker compose`, `python -m ...`) are not warned. Launchers or wrappers not in the lists (`timeout 60`, `exec`, `env -i`, a quoted `FOO="a b"` value, `npx -p pkg bin`, `uv tool run` variants) are missed, as are more than eight words before `--port`, `-p 8089`, a port set only by `PORT=`, and `aegra --verbose dev`.
- An MCP command whose name has no `mcp` is not matched; a word that merely contains `mcp` (`gmcp-tool --port 1`) warns.
- The loopback check reads only the text of the same segment. It cannot see a `--host` that is overridden later (`--host 127.0.0.1 --host 0.0.0.0` is silenced), a comment, or a bind set in a config file. `HOST=127.0.0.1 aegra dev` still warns: the engine also tests a copy of the command with leading `NAME=value` words removed, and that copy matches. The message therefore tells the agent to put `HOST=127.0.0.1` in `.env` for aegra (the advisory's own workaround) and `--host 127.0.0.1` for an MCP server, not the env-prefix form; a compliant `.env` start is still warned because the gate cannot read `.env`, and the stats counter counts it, so compliant aegra starts add to the noise count. `HOST=127.0.0.1 npx x-mcp --port 1` warns for the same reason; the `HOST=127.0.0.1 aegra dev` case is pinned by a test.
- The engine splits commands at `;`, `&`, `|` without looking at quotes, so `git commit -m "fix; mcp-x --port 1"` can warn.
- A quoted value, `127.0.0.2`, `127.1` and `127.0.0.1:PORT` do not count as loopback (the first is accepted, the others warn); a line continuation or a `$(...)` inside the segment cuts the loopback check short; `--host` text inside another argument's value silences the gate.
- `--port` is taken to mean an HTTP server; that comes from the advisory and is not tested against each server.

Noise bar and rollback (manual, not automated; the scheduled run is not a repository file, so if it stops the count stops and the gate simply stays on): the stats file keeps cumulative counters per gate and per project (`byProject[<project>].byGate[<id>].warned`). The scheduled run "ThumbGate: threat and default-block check (daily)" (created outside this repository) writes that day's count to `/mnt/project-files/security/threat-log.md`; weekly values are differences between daily lines. "Active project" means a project key that recorded at least one gate evaluation that week. The review trigger is any single active project with more than 5 warnings of this gate in a week (the stats file already keeps the count per project; the daily line records the highest per-project count and the sum). The number 5 is a guess with no measured baseline. The first review is a fixed date, 2 weeks after the release that contains this change, whether or not the trigger fired. The bar is deliberately cheap: the outcome is warn-stays unless a person calls the hits harmless. At the review the gate stays a warning unless a trigger fired and Igor Ganapolsky (the repository owner), in the chat of the project thread that owns this work, calls the hits harmless; only then does the owner agent (the Claude session that owns this repository's backlog) open a one-line PR changing `action` to `log` (edits under `config/gates/` need the normal PR route; agents cannot change them from a running install). A review with no trigger and no such statement changes nothing and is logged. Promotion to `ask` needs a separate design.

## Alternatives

- `log` only: the agent sees nothing, which defeats the purpose. Rejected; kept as the rollback target.
- `ask` for these commands: higher protection, but the day's critiques were about false blocks and local development servers are routine. Rejected for the first rollout.
- A broader "any `--port` / `--host 0.0.0.0` server" gate: far more false hits (dev servers, test runners). Rejected; revisit with the noise data.
- Block when `HOST=0.0.0.0` is in `.env`: needs file reads in a gate; not available in the declarative layer.

## Files

1. `config/gates/default.json` (protected gate-logic path): append the gate at the end of the array.
2. `config/risk-taxonomy.json`: map the gate to `privilege-escalation` (a test requires every default gate to map to exactly one risk). It is the nearest existing risk: an exposed unauthenticated tool server hands control of the host to whoever reaches it. No new risk is added for one warning.
3. `tests/warn-gates-instruction-files-secrets.test.js` (existing file, kept under its name so the `test:security-baseline` entry stays): adds the cases above (positives, loopback and look-alike negatives, `sudo` and `::1` forms) through `evaluateGates` (declarative layer, temporary `HOME`), a test that the last two gate ids are the instruction-file gate and this one, deny checks that stay unchanged, and timing checks (under 200 ms) for both patterns on adversarial input (long `;`, `(` and `{` runs, repeated `a=`, repeated `mcp `, long flag runs, a 100 KB command word, a long space run inside `aegra dev`).
4. `.changeset/agent-server-exposure-warn.md`: patch (adds one warning, changes no decision).

Verification, in order. (1) Before merge: `npm run test:security-baseline` and `node --test tests/risk-taxonomy.test.js`. The positive and negative cases from the test file run through the real `gate-check` CLI path on a PR build (fresh `HOME` per case) before merge. (2) After merge and the next release: install that release with `curl -fsSL -o thumbgate-install.sh https://thumbgate.ai/install.sh && sh thumbgate-install.sh --version <release>` in a project initialised by `thumbgate init --agent claude-code`, then pipe the cases as JSON to `thumbgate gate-check`: the positive cases name `agent-server-network-exposed` (the `-y` and `uvx` cases may show the baseline's ask as the decision), the negatives do not. This is a `gate-check` run, not a live-agent run, and the report will say so.

Implementation status: the gate, its tests, the taxonomy entry and the changeset are in this change's working tree, written after the probe and before the design review (the review reads the code). The probe described in the Problem section ran against `main` at a157650 and against release 1.107.2 before the gate existed. "Strict mode" means `THUMBGATE_STRICT_ENFORCEMENT=1`; "live governance mode" means `THUMBGATE_GOVERNANCE_MODE=live`.

## Appendix: the pattern, verbatim

```
(?:^|[;&|({][ \t]{0,20})(?![^;&|({\n]{0,300}(?:--host(?:=|\s{1,3})|\bHOST=)["']?(?:127\.0\.0\.1|localhost|\[?::1\]?)(?=[\s;&|)}"']|$))(?:(?:[A-Za-z_]\w{0,40}=\S{0,200}|sudo|env|command|nohup|time)\s+){0,4}(?:(?:(?:uv\s+run|poetry\s+run|pipx\s+run)\s+)?(?:[\w./-]{0,60}/)?aegra\s+dev(?![\w-])|(?:(?:npx|bunx|pnpx|uvx|pnpm\s+(?:dlx|exec)|yarn\s+dlx|npm\s+exec|bun\s+x|uv\s+(?:run|tool\s+run))\s+(?:-\S{1,40}\s+){0,4})?[\w./@:-]{0,100}mcp[\w./@:-]{0,100}(?:\s+\S{1,100}){0,8}?\s+--port(?![\w-]))
```

<!-- design-review
verdict: GO
doc_sha256: e1441bf60abc5457068f18fd5e9d3ef9e8c77ea07b5317ce38147f5bb092a86c
author_run: claude-session-01XTbxEZ8nT3t7G84EVz2Hzx
stamped_at: 2026-12-30T10:55:45Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-30-agent-server-exposure-warn/comprehension.md
report_sha256 comprehension: 5df59911127d8024a567c4642f5faf8660c5868bc665d540ef50d177bec6031a
review adversarial: docs/designs/reviews/2026-12-30-agent-server-exposure-warn/adversarial.md
report_sha256 adversarial: 4c6a0293acc5c6f9e5c958b87422040412f188b2f5677fbcb18cf2fb05312393
review readiness: docs/designs/reviews/2026-12-30-agent-server-exposure-warn/readiness.md
report_sha256 readiness: 098bae7f1b9d8f263beee35891fd340ddc4f399dbd64c0a807c6da66a1eb238d
-->
