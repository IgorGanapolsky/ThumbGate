# Warn on agent-instruction rule file writes

## Problem

One action seen in Dec 2026 agent-incident reports passes the default gates with no signal. This was checked by sending it as `gate-check` JSON to installed release 1.107.2, in a project set up with `thumbgate init --agent claude-code`: an agent creates or edits a file that other agents then obey (`.cursor/rules/*`, `.windsurf/rules/*`, `.github/copilot-instructions.md`, `.github/instructions/*.instructions.md`). Evidence: the Adversa AI coding-agent incident roundup (https://adversa.ai/blog/ai-coding-agent-incidents/) and the Dec 2026 Shai-Hulud variant that targets AI agents (https://www.darkreading.com/cyberattacks-data-breaches/shai-hulud-returns-targeting-ai-agents).

The change starts as a warning. A warning adds a line the agent sees and is counted in the gate stats (`byGate.<id>.warned`). It never blocks, and its message contains none of the words that make strict mode ask (`strictWarningsAsk` in `scripts/gate-check-core.js` matches `destructive_delete|data_loss|data-loss|secret|high_risk_action|warehouse-catalog-delete|db-raw-sql-no-migration` in the note), so strict mode and live governance mode leave it a warning. No existing decision changes.

Two earlier ideas are not part of this change:

- Allowing `git push --force-with-lease` on feature branches. The adversarial review found it unsafe as drafted (see Deferred).
- A warning for `gh secret set` and `gh variable set`. It was built and reviewed, then taken out: the review found that a warning that ends the gate loop hides a block a person earned from repeated thumbs-down (with `THUMBGATE_THUMBS_DOWN_BLOCKS=1`, learned gates load after `default.json`). Fixing that means a warn must not end the loop when a later block matches, which changes first-match semantics for every warn gate and needs its own design review. It also needed a change to strict-mode ordering. Both wait for that review.

## Terms

- Session: one agent run, as the harness reports it; the warning display cap is counted per session.
- Protected gate-logic path: a path listed in `config/design-review-policy.json` (here `config/gates/**`); changing it needs the design review that produced this document.
- Stats file: the gate counters ThumbGate keeps under its state directory; `thumbgate stats` prints them.
- Gate: one rule in `config/gates/default.json` with a tool filter (`toolNames`), a regex (`pattern`) and an `action`. `layer` and `severity` are labels shown in reports; they do not change the decision.
- Actions: `block` (reported by `gate-check` as `deny`; same thing), `warn` (the call runs, the agent sees a message), `log` (recorded only), `ask` (a person must approve).
- Declarative layer: the gates in `default.json`, tried in file order, after a few earlier checks (catastrophic gates such as `force-push`, proven lessons and a person's own `hardDeny` gates are tried first); the first gate that matches with `warn` or `block` ends the loop (`log` and `ask` do not end it). The security baseline (`scripts/security-baseline.js`, rules named `tg-sec-*`) is a separate layer with ask and deny decisions only. `gate-check` runs both.
- `gate-check`: `node bin/cli.js gate-check` (installed: `thumbgate gate-check`) reads `{"tool_name","tool_input"}` JSON on stdin and prints the decision.

## Goals and non-goals

Goals: a visible signal for the action; no new block or ask in any mode; a noise bar someone can measure.
Non-goals: changing any existing deny or ask decision; covering writes made through shell redirects; covering AGENTS.md, CLAUDE.md and GEMINI.md (agents edit those daily); covering other tools' rule folders (`.cursorrules`, `.clinerules`, `.roo/rules`, `.continue/rules`, `.kiro/steering`). Those are a follow-up once this gate shows its noise level.

## Proposed design

One declarative gate appended at the END of the `gates` array in `config/gates/default.json`, after the last block gate. Warn gates are first-match-wins, so a warn placed before a block gate would swallow that block (the file documents this in the `_ordering` note at `default.json` line 450). Appending after every shipped block gate keeps those blocks first.

Not covered: gates loaded after `default.json` (a person's learned or extra gates, harness gates; `loadGatesConfig` puts only proven lessons and owner `hardDeny` gates ahead of it) sit behind this warn in the full evaluation path. A learned block on writing an instruction file would be shadowed in the `gate-check` path; the settings-only hook floor (`evaluateDeclarativeBlocks`) skips warn gates, so a hard block of that kind still fires there. This needs someone to have earned a block on exactly this path class through repeated thumbs-down, which is rare for rule files. It is the same limit that made the `gh` warning wait, kept here because the effect is much smaller (an instruction-file write, not a CI secret), and it is covered by the follow-up design.

The pattern is a JavaScript regular expression. A leading `(?i)` is not valid JavaScript on its own; the engine's `compileGatePattern` converts it to the `i` flag, and the test does the same.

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
}
```

How matching works, from `buildMatchSurfaces` in `scripts/gates-engine.js`: the engine builds several strings per call (the command, inner commands of `sh -c`, the file path, `<Tool> <path>`) and tests the pattern against each. `toolNames` limits the gate to Write, Edit and MultiEdit, so `cat .cursor/rules/x` (Bash) and Read calls never reach it. The pattern is anchored at the end of the path.

| Matches | Does not match |
| --- | --- |
| Write, Edit or MultiEdit of a path ending in `.cursor/rules/<anything>`, `.windsurf/rules/<anything>` (any letter case; `/` or `\\` separators), `.github/copilot-instructions.md`, or `.github/instructions/<name>.instructions.md`, at any depth | AGENTS.md, CLAUDE.md, GEMINI.md, `.cursor/mcp.json`, other `.cursor/` files, any Bash or Read call |

`.cursor/mcp.json` is not matched by the pattern; this design makes no claim about how the baseline treats it.

Accepted effect of a warn: it returns before the post-loop checks (memory guard: a deny when a similar action failed before; workflow sentinel: a deny when a multi-step workflow is out of order; broker receipt: a check that a brokered action has a receipt). For a Write to an instruction file the person gets the warning instead of a memory-guard deny. This narrows an existing control for this kind of action. "No existing decision changes" therefore means: no shipped gate's decision changes. No test pins the skipped post-loop checks.

Warning display: only the first warning per gate per session is shown (`scripts/warn-budget.js`), and at most 8 warnings per session in all; the stats counter still increments for every match. The message is advice to the agent, not a control a manipulated agent must obey, so this is a signal and a log, not protection. `NotebookEdit` is not listed because the engine reads only `file_path` and `path`, and notebook paths never match.

Coverage: the tool names are Claude Code's. Other agents are covered only where their ThumbGate adapter reports calls as `Write`, `Edit` or `MultiEdit`; this design claims no more, and the check uses `--agent claude-code`.

Known limits, accepted: a write through Bash (`cat > .cursor/rules/x`, `tee`, `sed -i`) is not warned. AGENTS.md, CLAUDE.md and GEMINI.md are excluded because this repository's own agents edit them in many sessions, so a warning there would be ignored; the residual risk is that an attacker's edit to them is not flagged.

Legitimate hits in this repository: edits to `.cursor/rules/egm.mdc` warn (the only file in those folders).

Noise bar and rollback (manual, not automated; the scheduled run was created by the owner agent in this project's cloud scheduler and is not a repository file, so if it stops the count stops and the gate simply stays on): the stats file keeps cumulative counters per gate and per project (`byProject[<project>].byGate[<id>].warned`). The scheduled run "ThumbGate: threat and default-block check (daily)" (set up outside this repository) writes that day's count for the gate id to `/mnt/project-files/security/threat-log.md`; weekly values are differences between daily lines. "Active project" means a project key that recorded at least one gate evaluation that week. The review trigger is any single active project with more than 5 warnings in a week, counted across sessions. The number 5 is a guess with no measured baseline; the first review also revisits it. The first review is a fixed date, 2 weeks after the release that contains this change, whether or not the trigger fired. "The person" is the repository owner, in the chat of the project thread that owns this work. The counts are read from the stats file on the machine where the scheduled run executes (one install, which is a sample, not a population); `thumbgate stats` is the manual way to read the same counters. A trigger alone starts the review; the downgrade needs a trigger and the person calling the hits harmless in chat (a thumbs-down alone is ambiguous and is not used). On both, the owner agent (the Claude session that owns this repository's backlog) opens a one-line PR changing `action` to `log`; the repository's normal PR review applies. Promotion to `ask` needs a separate design.

## Deferred

Force-with-lease. Adversarial findings to resolve before any lease loosening:
- `git push --force-with-lease origin HEAD` while on main, glob refspecs (`refs/heads/*:refs/heads/*`), `release/*`, `-o x` or `--repo X` shifting the parsed remote, and dynamic words are not recognised by the baseline's refspec check, so exempting lease from the declarative `force-push` gate would open them.
- `protected-branch-push` already hard-denies a lease push to main, master or develop, so the baseline's "ask" for main is not reachable there.
- Two tests pin today's behaviour: `tests/shipped-gate-regex-audit-fixes.test.js` (line 96) and `tests/security-baseline.test.js` (line 103). `on-demand-careful-mode` also matches lease.
- A safe form allows lease only when the destination is a literal branch name outside the protected list, with no `HEAD`, `@`, glob, empty or dynamic word. That needs its own design review.

Warn must not hide a later block, plus the `gh secret set` / `gh variable set` warning. A warn that ends the loop shadows a learned or extra block that loads after `default.json`. The follow-up design decides how a warn can stay a warning without ending the loop when a later gate would block, and re-adds the `gh` warning (its pattern, tests and strict-mode ordering were written and reviewed in this thread's history and are in the closed review reports under `docs/designs/reviews/2026-12-30-warn-gates-instruction-files-secrets/`).

## Alternatives

- `log` from day one. Lower noise, but the agent sees nothing, which defeats the purpose for the incident class above. Rejected; kept as the rollback target.
- Make the gate ask. Higher protection, but the day's critiques were about false blocks. Rejected for the first rollout.
- Include AGENTS.md, CLAUDE.md, GEMINI.md. Rejected: these are edited in many sessions, so a warning there would be ignored.

## Files

1. `config/gates/default.json` (protected gate-logic path): append the gate above at the end of the array.
2. `config/risk-taxonomy.json`: map `agent-instruction-file-write` to the `supply-chain` risk (a test requires every default gate to map to one risk).
3. `tests/warn-gates-instruction-files-secrets.test.js` (new): calls `evaluateGates(tool, input)` from `scripts/gates-engine.js` (the declarative layer only), with `HOME`, `THUMBGATE_FEEDBACK_DIR` and `THUMBGATE_STATE_DIR` pointed at a temporary directory so a machine's learned gates, extra gates and stats cannot change a result. It must warn: Write `/r/.cursor/rules/x.mdc`, nested `/r/pkg/.cursor/rules/a/b.mdc`, `/r/.windsurf/rules/x.md`, `/r/.github/copilot-instructions.md`, `/r/.github/instructions/a.instructions.md`, a nested `.github/instructions/sub/` file, `.Cursor/Rules/x.mdc`, a name with a space, a Windows backslash path, Edit and MultiEdit. It must stay silent: Write `/r/AGENTS.md`, `/r/.cursor/mcp.json`; Read `/r/.cursor/rules/x.mdc`; Bash `cat .cursor/rules/x.mdc`. It must still deny `git push origin main`, `git push --force origin f` and `git push --force-with-lease origin feature` (the last pins the deferred behaviour). Two more tests: the new id is the final entry of `default.json` itself (read from the file; a later legitimate append must update this test, which is the intent), and the pattern finishes adversarial inputs (a 100 KB slash run, a 4,096-character path of repeated `.github/instructions/`, a long `.cursor/rules/` run) in under 200 ms (the bound is loose on purpose so slow CI does not flake).
4. `package.json`: add the test file to the `test:security-baseline` script; `tests/test-suite-parity.test.js` requires every test file to be listed in some script.
5. `.changeset/warn-gates-instruction-files-secrets.md`: patch, because it adds one warning and changes no decision.

Verification, in order. (1) Before merge: `npm run test:security-baseline` and `node --test tests/risk-taxonomy.test.js` (declarative layer; the silent cases assert only that the new gate id is absent). (2) After merge and the next release: install that release with `curl -fsSL -o thumbgate-install.sh https://thumbgate.ai/install.sh && sh thumbgate-install.sh --version <release>` (the route in CLAUDE.md) in a project initialised by `thumbgate init --agent claude-code`, then pipe the test cases as JSON to `thumbgate gate-check`. Expected, with both layers running (a pass means the output names the gate id `agent-instruction-file-write` for the warn cases and does not name it for the others; `<release>` is the first release after the merge): the warn cases print a warning naming the gate id; Write `.cursor/mcp.json` is judged by the baseline and is not expected to be silent, only not to name this gate; `git push --force-with-lease origin feature` is denied by the `force-push` gate, as today. This is a `gate-check` run, not a live-agent run, and the report will say so.

<!-- design-review
verdict: GO
doc_sha256: e25bcf3a02ca908b6c2361179c855a4217e2514b3ea16126776fd472fcbc3b4b
author_run: claude-session-01XTbxEZ8nT3t7G84EVz2Hzx
stamped_at: 2026-12-30T03:53:19Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-30-warn-gates-instruction-files-secrets/comprehension.md
report_sha256 comprehension: 687666dc5f5c5992c58ed23c7a312429c59a644b6ee6df26439a005584d0b0b7
review adversarial: docs/designs/reviews/2026-12-30-warn-gates-instruction-files-secrets/adversarial.md
report_sha256 adversarial: c91bcd0e74182f55681b5fdf4b9a12656fa09416394eb0b3f9deaf0002438027
review readiness: docs/designs/reviews/2026-12-30-warn-gates-instruction-files-secrets/readiness.md
report_sha256 readiness: 7c7aa1469338474a97fee23d803fa23eebcca2db784236199326634f8483ca24
-->
