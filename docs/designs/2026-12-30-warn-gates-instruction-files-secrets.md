# Warn on agent-instruction rule files and repository secret writes

## Problem

Two actions seen in Dec 2026 agent-incident reports pass the default gates with no signal. This was checked by sending each action as `gate-check` JSON to installed release 1.107.2, in a project set up with `thumbgate init --agent claude-code`:

1. An agent creates or edits a file that other agents then obey: `.cursor/rules/*`, `.windsurf/rules/*`, `.github/copilot-instructions.md`, `.github/instructions/*.instructions.md`. Evidence: the Adversa AI coding-agent incident roundup (https://adversa.ai/blog/ai-coding-agent-incidents/) and the Dec 2026 Shai-Hulud variant that targets AI agents (https://www.darkreading.com/cyberattacks-data-breaches/shai-hulud-returns-targeting-ai-agents).
2. An agent runs `gh secret set` or `gh variable set`. That changes what a repository's CI can read or run.

Both start as warnings. A warning adds a line the agent sees and is counted in the gate stats (`byGate.<id>.warned`). By itself a warning never blocks. One exception, kept on purpose: with `THUMBGATE_STRICT_ENFORCEMENT=1` or governance mode `live`, `strictWarningsAsk` in `scripts/gate-check-core.js` turns any warning whose note matches `destructive_delete|data_loss|data-loss|secret|high_risk_action|warehouse-catalog-delete|db-raw-sql-no-migration` into an `ask`, so the `gh-secret-variable-set` warning asks a person in strict mode (Codex turns that ask into a deny). `gate-check-core.js` converts the warning to an ask before the once-per-session display budget can hide a repeat, so every matching call asks, not only the first (a two-line ordering change). This is a deliberate decision change in strict mode and live governance mode only, and it applies to every existing warning whose note matches that expression, not just the new gate: before, such a warning asked once per session per gate and later repeats ran; now each repeat asks. Accepted, because strict mode exists to ask on those classes; outside strict mode nothing changes. The test pins the `gh` case only. That is the intended meaning of strict mode and is pinned by no new rule here; the file gate's note has no such word and stays a warning.

Allowing `git push --force-with-lease` on feature branches was in the first draft. The adversarial review found it unsafe as drafted (see Deferred). It is not part of this change.

## Terms

- Session: one agent run, as the harness reports it; the warning display cap is counted per session.
- Protected gate-logic path: a path listed in `config/design-review-policy.json` (here `config/gates/**`); changing it needs the design review that produced this document.
- Stats file: the gate counters ThumbGate keeps under its state directory; `thumbgate stats` prints them.
- Gate: one rule in `config/gates/default.json` with a tool filter (`toolNames`), a regex (`pattern`) and an `action`. `layer` and `severity` are labels shown in reports; they do not change the decision.
- Actions: `block` (reported by `gate-check` as `deny`; same thing), `warn` (the call runs, the agent sees a message), `log` (recorded only), `ask` (a person must approve).
- Declarative layer: the gates in `default.json`, tried in file order, after a few earlier checks (catastrophic gates such as `force-push`, proven lessons and a person's own `hardDeny` gates are tried first); the first gate that matches with `warn` or `block` ends the loop (`log` and `ask` do not end it). The security baseline (`scripts/security-baseline.js`, rules named `tg-sec-*`) is a separate layer with ask and deny decisions only. `gate-check` runs both.
- `gate-check`: `node bin/cli.js gate-check` (installed: `thumbgate gate-check`) reads `{"tool_name","tool_input"}` JSON on stdin and prints the decision.

## Goals and non-goals

Goals: a visible signal for the two actions; no new hard blocks outside strict mode (see above); a noise bar someone can measure.
Non-goals: changing any existing deny or ask decision; covering writes made through shell redirects; covering AGENTS.md, CLAUDE.md and GEMINI.md (agents edit those daily); covering other tools' rule folders (`.cursorrules`, `.clinerules`, `.roo/rules`, `.continue/rules`, `.kiro/steering`). Those are a follow-up once the first two show their noise level.

## Proposed design

Two declarative gates appended at the END of the `gates` array in `config/gates/default.json`, after the last block gate. Warn gates are first-match-wins, so a warn placed before a block gate would swallow that block (the file already documents this at `sandbox-escape-host-breakout`). Appending after every shipped block gate keeps those blocks first. Not covered: gates loaded after `default.json` (a person's learned or extra gates, harness gates; `loadGatesConfig` puts only proven lessons and owner `hardDeny` gates ahead of it) sit behind these two warns in the full evaluation path. The settings-only hook floor (`evaluateDeclarativeBlocks`) skips warn gates, so a hard block of that kind still fires there. Accepted for this rollout by the repository owner agent (the Claude session that owns this repository's backlog; no human review of this trade-off has been recorded); it affects people who earned a hard block on `gh secret set` through repeated thumbs-down, a rare case. Here "owner" means a person who set the gate in their own gate config; a gate earned by repeated thumbs-down is an auto-promoted gate and is pushed after `default.json`, so it is shadowed by these warns. The new gates are not placed earlier because that would let them swallow shipped block gates, which is the larger risk.

The patterns are JavaScript regular expressions. A leading `(?i)` is not valid JavaScript on its own; the engine's `compileGatePattern` converts it to the `i` flag, and the test does the same.

```json
{
  "id": "agent-instruction-file-write",
  "layer": "Execution",
  "toolNames": [
    "Write",
    "Edit",
    "MultiEdit"
  ],
  "pattern": "(?i)(?:^|[/\\\\])(?:[.]cursor[/\\\\]rules[/\\\\].+|[.]windsurf[/\\\\]rules[/\\\\].+|[.]github[/\\\\]copilot-instructions[.]md|[.]github[/\\\\]instructions[/\\\\].*[.]instructions[.]md)$",
  "action": "warn",
  "message": "This file tells other AI agents what to do. Check that you were asked to change it and that it contains nothing that sends data out or runs commands.",
  "severity": "medium"
},
{
  "id": "gh-secret-variable-set",
  "layer": "Execution",
  "toolNames": [
    "Bash"
  ],
  "pattern": "(?:^|[;&|({]\\s*|\\b(?:then|do)\\s+)(?:(?:[A-Za-z_]\\w{0,40}=\\S{0,200}|sudo(?:\\s+-\\S+(?:\\s+\\S+)?)?|env|command|nohup|time)\\s+){0,4}(?:[\\w.-]{0,60}/){0,6}gh\\s+(?:(?:-[A-Za-z]\\s+(?!(?:secret|variable)\\b)\\S+|--[\\w-]+(?:=\\S+|\\s+(?![-\\s])(?!(?:secret|variable)\\b)\\S+)?)\\s+){0,4}(?:secret|variable)\\s+(?:(?:-[A-Za-z]\\s+(?!set\\b)\\S+|--[\\w-]+(?:=\\S+|\\s+(?![-\\s])(?!set\\b)\\S+)?)\\s+){0,4}set\\b",
  "action": "warn",
  "message": "This changes a repository secret or variable that CI can read. Confirm you were asked to, and never print the value.",
  "severity": "medium"
}
```

How matching works, from `buildMatchSurfaces` in `scripts/gates-engine.js`: the engine builds several strings per call (the command, inner commands of `sh -c`, the file path, `<Tool> <path>`) and tests the pattern against each. `toolNames` limits a gate to those tools, so `cat .cursor/rules/x` (Bash) and Read calls never reach the file gate. The file pattern is anchored at the end of the path and the `gh` pattern at the start of a command or after `;`, `&`, `|`, `(`, so `echo "gh secret set"`, `rg "gh secret set"` and commit-message text, where the phrase follows a quote, do not match.

What each gate matches and ignores:

| Gate | Matches | Does not match |
| --- | --- | --- |
| `agent-instruction-file-write` | Write, Edit or MultiEdit of a path ending in `.cursor/rules/<anything>`, `.windsurf/rules/<anything>` (any letter case; `/` or `\\` separators), `.github/copilot-instructions.md`, or `.github/instructions/<name>.instructions.md`, at any depth | AGENTS.md, CLAUDE.md, GEMINI.md, `.cursor/mcp.json`, other `.cursor/` files, any Bash or Read call |
| `gh-secret-variable-set` | Bash `gh [flags] secret set` or `gh [flags] variable set`, also after `sudo`, `&&`, `;`, `\|` or `(` | `gh secret list`, `gh secret delete`, `gh variable list`, the phrase inside echo, rg or a quoted message |

The baseline and the declarative layer are evaluated separately. If the baseline asks or denies, that decision wins and the warning is not needed. The baseline's `tg-sec-secret-change` covers only `secret|variable delete|remove`, which is why `set` is silent today. `.cursor/mcp.json` is not matched by the pattern; this design makes no claim about how the baseline treats it.

Accepted effects of a warn, stated once:

1. It returns before the post-loop checks (memory guard: a deny when a similar action failed before; workflow sentinel: a deny when a multi-step workflow is out of order; broker receipt: a check that a brokered action has a receipt). For a Write to an instruction file the person gets the warning instead of a memory-guard deny. This narrows an existing control for these two kinds of action. "No existing decision changes" in this document therefore means: no shipped gate's decision changes outside strict mode. No test pins the skipped post-loop checks.
2. Earlier warn gates win. `env-file-edit` (no `toolNames`, matches any `.env` text) takes `gh secret set X -f .env`, the common bulk form, and shows the wrong message "Editing .env file". `deny-network-egress` takes a `curl` to a host that is not on its allow list piped into `gh secret set`. The new gate does not count either, so weekly counts undercount these forms. Tests pin both cases (inputs: `gh secret set X -f .env`; `curl https://example.invalid/x | gh secret set TOKEN`; the assertion is that the returned gate id is not `gh-secret-variable-set`), so a later reorder is a visible decision.
3. In strict mode the `gh` warning asks a person (see the start of this document); the stats counter counts it as a warning. The strict-mode check reads the warning text (the gate's `message`, called the note in `gate-check` output); if that text includes the target path, a file path containing "secret" could also trigger an ask for the file gate. That is the same strict-mode meaning and is accepted.

Warning display: only the first warning per gate per session is shown (`scripts/warn-budget.js`), and at most 8 warnings per session in all; the stats counter still increments for every match. The message is advice to the agent, not a control a manipulated agent must obey, so this is a signal and a log, not protection. `NotebookEdit` is not listed because the engine reads only `file_path` and `path`, and notebook paths never match.

Coverage: the tool names are Claude Code's. Other agents are covered only where their ThumbGate adapter reports calls as `Write`, `Edit`, `MultiEdit` or `Bash`; this design claims no more, and the check uses `--agent claude-code`.

Known limits, accepted: a write through Bash (`cat > .cursor/rules/x`, `tee`, `sed -i`) is not warned; `gh api -X PUT .../actions/secrets/NAME` and wrapper scripts are not warned; any quoted `; ` or `&&` segment containing `gh secret set` can false-warn, which is harmless for a warning; `gh -Ro/r secret set`, `gh.exe`, and a quoted environment value with spaces are missed; `echo "... do gh secret set"` and `then gh secret set` inside prose are false matches (the pattern also accepts `{`, `then` and `do` as command starts); wrappers not listed in the pattern (`timeout 30 gh`, `if gh`, `! gh`, `xargs -I{} gh`) are missed (plain `xargs gh` is stripped by the engine and does match); a line that starts with `gh secret set` inside a multi-line heredoc or commit message is a false match, because the engine splits commands on newlines. AGENTS.md, CLAUDE.md and GEMINI.md are excluded because this repository's own agents edit them in many sessions, so a warning there would be ignored; the residual risk is that an attacker's edit to them is not flagged.

Legitimate hits in this repository: edits to `.cursor/rules/egm.mdc` warn (the only file in those folders). `scripts/rotate-stripe-webhook-secret.js` calls `gh secret set` from inside Node, so the hook sees `node scripts/...` and does not warn; that is an accepted wrapper miss. 

Noise bar and rollback (manual, not automated; the scheduled run was created by the owner agent in this project's cloud scheduler and is not a repository file, so if it stops the count stops and the gate simply stays on): the stats file keeps cumulative counters per gate and per project (`byProject[<project>].byGate[<id>].warned`). The scheduled run "ThumbGate: threat and default-block check (daily)" (set up outside this repository) writes that day's counts for both gate ids to `/mnt/project-files/security/threat-log.md`; weekly values are differences between daily lines. "Active project" means a project key that recorded at least one gate evaluation that week. The review trigger is any single active project with more than 5 warnings of one gate in a week, counted across sessions. The number 5 is a guess with no measured baseline; the first review also revisits it. The first review is a fixed date, 2 weeks after the release that contains this change, whether or not the trigger fired. "The person" is the repository owner, in the chat of the project thread that owns this work. The counts are read from the stats file on the machine where the scheduled run executes (one install, which is a sample, not a population); `thumbgate stats` is the manual way to read the same counters. A trigger alone starts the review; the downgrade needs a trigger and the person calling the hits harmless in chat (a thumbs-down alone is ambiguous and is not used). On both, the owner agent (the Claude session that owns this repository's backlog) opens a one-line PR changing `action` to `log`; the repository's normal PR review applies. Promotion to `ask` needs a separate design.

## Deferred: force-with-lease

Adversarial findings to resolve before any lease loosening:
- `git push --force-with-lease origin HEAD` while on main, glob refspecs (`refs/heads/*:refs/heads/*`), `release/*`, `-o x` or `--repo X` shifting the parsed remote, and dynamic words are not recognised by the baseline's refspec check, so exempting lease from the declarative `force-push` gate would open them.
- `protected-branch-push` already hard-denies a lease push to main, master or develop, so the baseline's "ask" for main is not reachable there.
- Four tests pin today's behaviour: `tests/shipped-gate-regex-audit-fixes.test.js` (line 96), `tests/force-push-inert-text.test.js`, `tests/default-hard-block-corpus.test.js`, `tests/security-baseline.test.js` (line 103). `on-demand-careful-mode` also matches lease.
- A safe form allows lease only when the destination is a literal branch name outside the protected list, with no `HEAD`, `@`, glob, empty or dynamic word. That needs its own design review.

## Alternatives

- `log` from day one. Lower noise, but the agent sees nothing, which defeats the purpose for the incident classes above. Rejected; kept as the rollback target.
- Make both gates ask. Higher protection, but the day's critiques were about false blocks and `gh secret set` is routine in some repositories. Rejected for the first rollout.
- Reuse the baseline's `tg-sec-secret-change`. It covers only delete and remove, and the baseline has no pure-warning decision; a warning belongs in the declarative layer where `env-file-edit` already lives. Rejected.
- Include AGENTS.md, CLAUDE.md, GEMINI.md. Rejected: these are edited in many sessions, so a warning there would be ignored.

## Files

1. `config/gates/default.json` (protected gate-logic path): append the two gates above at the end of the array.
2. `tests/warn-gates-instruction-files-secrets.test.js` (new): calls `evaluateGates(tool, input)` with `HOME`, `THUMBGATE_FEEDBACK_DIR` and `THUMBGATE_STATE_DIR` pointed at a temporary directory (so a machine's learned gates, extra gates and stats cannot change a result or be changed by it), from `scripts/gates-engine.js`, the declarative layer only, in the style of `tests/gates-engine.test.js:534`. It must warn: Write `/r/.cursor/rules/x.mdc`, nested `/r/pkg/.cursor/rules/a/b.mdc`, `/r/.windsurf/rules/x.md`, `/r/.github/copilot-instructions.md`, `/r/.github/instructions/a.instructions.md`, a nested `.github/instructions/sub/` file, `.Cursor/Rules/x.mdc`, a name with a space, a Windows backslash path, MultiEdit; Bash `gh secret set X`, `gh -R o/r secret set X`, `gh secret -R o/r set X`, `gh variable -R o/r set Y`, `gh secret --repo o/r set X`, `cd x && gh variable set Y`, `sudo gh secret set X`, `GH_TOKEN=x gh secret set X`, `env gh secret set X`, `/usr/bin/gh variable set Y`, `if true; then gh secret set X; fi`; silent additionally: `gh secret -R o/r delete X`, `gh secret -R o/r list`. It must stay silent: Write `/r/AGENTS.md`, `/r/.cursor/mcp.json`; Read `/r/.cursor/rules/x.mdc`; Bash `cat .cursor/rules/x.mdc`, `gh secret list`, `gh variable list`, `gh secret delete X`, `echo "gh secret set"`, `rg "gh secret set" docs`, `git commit -m "docs: gh secret set"`. It must still block: `gh secret set X && git push --force origin f` (deny from `force-push`) and `gh secret set X && git push origin main` (deny from `protected-branch-push`, a gate inside the loop, so only correct ordering keeps it from being swallowed), and `git push --force-with-lease origin feature` (pins the deferred behaviour). Two more tests: the two new ids are the final two entries of `default.json` itself (read from the file, not the merged list; a later legitimate append must update this test, which is the intent), and both patterns finish adversarial inputs (a 200-flag run; each of the following on its own: 100,000 `;`, 100,000 `&`, `;a` repeated 50,000 times, `;a=` repeated 25,000 times; a long slash run; a 4,096-character path of repeated `.github/instructions/`, since file paths are short and a 100 KB path is not a real input) in under 200 ms on a developer machine (earlier drafts took seconds; the bound is loose on purpose so slow CI does not flake). The tests also pin the `env-file-edit` and `deny-network-egress` shadowings.
3. `package.json`: add the test file to the `test:security-baseline` script (it also runs the hard-block corpus and parity tests); `tests/test-suite-parity.test.js` requires every test file to be listed in some script.
4. `.changeset/warn-gates-instruction-files-secrets.md`: patch, because it adds warnings only and changes no shipped gate's decision (see the accepted effects).

Verification, in order. (1) Before merge: `npm run test:security-baseline` (declarative layer only; the test file's silent cases assert only that the new gate id is absent). (2) After merge and the next release: install that release with `curl -fsSL -o thumbgate-install.sh https://thumbgate.ai/install.sh && sh thumbgate-install.sh --version <release>` (the route in CLAUDE.md) in a project initialised by `thumbgate init --agent claude-code`, then pipe the test cases as JSON to `thumbgate gate-check`. Expected, with both layers running (a pass means the output names the gate id `agent-instruction-file-write` or `gh-secret-variable-set` for warn cases and names neither for the others; `<release>` is the first release after the merge): the warn cases print a warning naming the new gate id; `gh secret delete X` and Write `.cursor/mcp.json` are judged by the baseline and are not expected to be silent, only not to name the new gate; `git push --force-with-lease origin feature` is denied by the `force-push` gate, as today. This is a `gate-check` run, not a live-agent run, and the report will say so.

<!-- design-review
verdict: GO
doc_sha256: 262eeb7c280dd6656306b565dbae3048a3f3cf647f955767e23cbe44e069492b
author_run: claude-session-01XTbxEZ8nT3t7G84EVz2Hzx
stamped_at: 2026-12-30T03:33:29Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-30-warn-gates-instruction-files-secrets/comprehension.md
report_sha256 comprehension: 687666dc5f5c5992c58ed23c7a312429c59a644b6ee6df26439a005584d0b0b7
review adversarial: docs/designs/reviews/2026-12-30-warn-gates-instruction-files-secrets/adversarial.md
report_sha256 adversarial: c91bcd0e74182f55681b5fdf4b9a12656fa09416394eb0b3f9deaf0002438027
review readiness: docs/designs/reviews/2026-12-30-warn-gates-instruction-files-secrets/readiness.md
report_sha256 readiness: 5c191c2e04c12df62bbb4cc3c4a9b62a3c80a080d055f34dfe8d7ca50199a956
-->
