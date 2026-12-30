# Warn on agent-instruction rule files and repository secret writes

## Problem

Two actions seen in Dec 2026 agent-incident reports pass the default gates with no signal. This was checked by sending each action as `gate-check` JSON to installed release 1.107.2, in a project set up with `thumbgate init --agent claude-code`:

1. An agent creates or edits a file that other agents then obey: `.cursor/rules/*`, `.windsurf/rules/*`, `.github/copilot-instructions.md`, `.github/instructions/*.instructions.md`. Evidence: the Adversa AI coding-agent incident roundup (https://adversa.ai/blog/ai-coding-agent-incidents/) and the Dec 2026 Shai-Hulud variant that targets AI agents (https://www.darkreading.com/cyberattacks-data-breaches/shai-hulud-returns-targeting-ai-agents).
2. An agent runs `gh secret set` or `gh variable set`. That changes what a repository's CI can read or run.

Both start as warnings. A warning adds a line the agent sees and is logged in the gate stats (`byGate.<id>.warned`); it never blocks.

Allowing `git push --force-with-lease` on feature branches was in the first draft. The adversarial review found it unsafe as drafted (see Deferred). It is not part of this change.

## Terms

- Gate: one rule in `config/gates/default.json` with a tool filter (`toolNames`), a regex (`pattern`) and an `action`. `layer` and `severity` are labels shown in reports; they do not change the decision.
- Actions: `block` (reported by `gate-check` as `deny`; same thing), `warn` (the call runs, the agent sees a message), `log` (recorded only), `ask` (a person must approve).
- Declarative layer: the gates in `default.json`, tried in file order; the first gate that matches with `warn` or `block` ends the loop. The security baseline (`scripts/security-baseline.js`, rules named `tg-sec-*`) is a separate layer with ask and deny decisions only. `gate-check` runs both.
- `gate-check`: `node bin/cli.js gate-check` (installed: `thumbgate gate-check`) reads `{"tool_name","tool_input"}` JSON on stdin and prints the decision.

## Goals and non-goals

Goals: a visible signal for the two actions; no new hard blocks; a noise bar someone can measure.
Non-goals: changing any existing deny or ask decision; covering writes made through shell redirects; covering AGENTS.md, CLAUDE.md and GEMINI.md (agents edit those daily); covering other tools' rule folders (`.cursorrules`, `.clinerules`, `.roo/rules`, `.continue/rules`, `.kiro/steering`). Those are a follow-up once the first two show their noise level.

## Proposed design

Two declarative gates appended at the END of the `gates` array in `config/gates/default.json`, after the last block gate. Warn gates are first-match-wins, so a warn placed before a block gate would swallow that block (the file already documents this at `sandbox-escape-host-breakout`). Appending after every shipped block gate keeps those blocks first. Not covered: gates loaded after `default.json` (a person's learned or extra gates, harness gates; `loadGatesConfig` puts only proven lessons and owner `hardDeny` gates ahead of it) sit behind these two warns in the full evaluation path. The settings-only hook floor (`evaluateDeclarativeBlocks`) skips warn gates, so a hard block of that kind still fires there. Accepted.

```json
{
  "id": "agent-instruction-file-write",
  "layer": "Execution",
  "toolNames": [
    "Write",
    "Edit",
    "MultiEdit"
  ],
  "pattern": "(?:^|[/\\\\])(?:[.][Cc]ursor[/\\\\][Rr]ules[/\\\\].+|[.][Ww]indsurf[/\\\\][Rr]ules[/\\\\].+|[.][Gg]ithub[/\\\\]copilot-instructions[.]md|[.][Gg]ithub[/\\\\]instructions[/\\\\](?:.+[/\\\\])?[^/\\\\]+[.]instructions[.]md)$",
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
  "pattern": "(?:^|[;&|({]\\s*|\\b(?:then|do)\\s+)(?:(?:[A-Za-z_]\\w*=\\S*|sudo(?:\\s+-\\S+(?:\\s+\\S+)?)?|env|command|nohup|time)\\s+)*(?:\\S*/)?gh\\s+(?:-{1,2}[\\w-]+(?:[= ]\\S+)?\\s+)*(?:secret|variable)\\s+set\\b",
  "action": "warn",
  "message": "This changes a repository secret or variable that CI can read. Confirm you were asked to, and never print the value.",
  "severity": "medium"
}
```

How matching works, from `buildMatchSurfaces` in `scripts/gates-engine.js`: the engine builds several strings per call (the command, inner commands of `sh -c`, the file path, `<Tool> <path>`) and tests the pattern against each. `toolNames` limits a gate to those tools, so `cat .cursor/rules/x` (Bash) and Read calls never reach the file gate. The file pattern is anchored at the end of the path and the `gh` pattern at the start of a command or after `;`, `&`, `|`, `(`, so `echo "gh secret set"`, `rg "gh secret set"` and commit-message text, where the phrase follows a quote, do not match.

What each gate matches and ignores:

| Gate | Matches | Does not match |
| --- | --- | --- |
| `agent-instruction-file-write` | Write, Edit, MultiEdit or NotebookEdit of a path ending in `.cursor/rules/<anything>`, `.windsurf/rules/<anything>`, `.github/copilot-instructions.md`, or `.github/instructions/<name>.instructions.md`, at any depth | AGENTS.md, CLAUDE.md, GEMINI.md, `.cursor/mcp.json`, other `.cursor/` files, any Bash or Read call |
| `gh-secret-variable-set` | Bash `gh [flags] secret set` or `gh [flags] variable set`, also after `sudo`, `&&`, `;`, `\|` or `(` | `gh secret list`, `gh secret delete`, `gh variable list`, the phrase inside echo, rg or a quoted message |

The baseline and the declarative layer are evaluated separately. If the baseline asks or denies, that decision wins and the warning is not needed. Two further effects of a warn are accepted: it returns before the post-loop checks (memory guard, workflow sentinel, broker receipt), so a Write to an instruction file gets the warning instead of a memory-guard deny; and `env-file-edit` (no `toolNames`, earlier in the file) matches any `.env` text, so a `gh secret set` command that mentions a `.env` file shows that gate's message and `gh-secret-variable-set` does not count it. The baseline's `tg-sec-secret-change` covers only `secret|variable delete|remove`, which is why `set` is silent today. `.cursor/mcp.json` is not matched by the pattern; this design makes no claim about how the baseline treats it.

Warning display: only the first warning per gate per session is shown (`scripts/warn-budget.js`), and at most 8 warnings per session in all; the stats counter still increments for every match. The message is advice to the agent, not a control a manipulated agent must obey, so this is a signal and a log, not protection. `NotebookEdit` is not listed because the engine reads only `file_path` and `path`, and notebook paths never match.

Coverage: the tool names are Claude Code's. Other agents are covered only where their ThumbGate adapter reports calls as `Write`, `Edit`, `MultiEdit` or `Bash`; this design claims no more, and the check uses `--agent claude-code`.

Known limits, accepted: a write through Bash (`cat > .cursor/rules/x`, `tee`, `sed -i`) is not warned; `gh api -X PUT .../actions/secrets/NAME` and wrapper scripts are not warned; any quoted `; ` or `&&` segment containing `gh secret set` can false-warn, which is harmless for a warning; wrappers not listed in the pattern (for example `xargs gh`) are missed. AGENTS.md, CLAUDE.md and GEMINI.md are excluded because this repository's own agents edit them in many sessions, so a warning there would be ignored; the residual risk is that an attacker's edit to them is not flagged.

Legitimate hits in this repository: edits to `.cursor/rules/egm.mdc` warn (the only file in those folders). `scripts/rotate-stripe-webhook-secret.js` calls `gh secret set` from inside Node, so the hook sees `node scripts/...` and does not warn; that is an accepted wrapper miss. Prose mentions in `.github/BOT-INTEGRATIONS.md` do not match the anchored pattern.

Noise bar and rollback (manual, not automated): the stats file keeps cumulative counters per gate and per project (`byProject[<project>].byGate[<id>].warned`). The scheduled run "ThumbGate: threat and default-block check (daily)" (set up outside this repository) writes that day's counts for both gate ids to `/mnt/project-files/security/threat-log.md`; weekly values are differences between daily lines. "Active project" means a project key that recorded at least one gate evaluation that week. The review trigger is more than 5 warnings per active project per week, counted across sessions (a single session can legitimately cross it). "Harmless" means the person said so in chat or gave the warning a thumbs-down; with neither, the gate stays. On a trigger the owner agent opens a one-line PR changing `action` to `log`; the repository's normal PR review applies. Promotion to `ask` needs a separate design.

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
2. `tests/warn-gates-instruction-files-secrets.test.js` (new): calls `evaluateGates(tool, input)` with `HOME` pointed at a temporary directory (so a machine's learned or extra gates cannot change a result), from `scripts/gates-engine.js`, the declarative layer only, in the style of `tests/gates-engine.test.js:534`. It must warn: Write `/r/.cursor/rules/x.mdc`, nested `/r/pkg/.cursor/rules/a/b.mdc`, `/r/.windsurf/rules/x.md`, `/r/.github/copilot-instructions.md`, `/r/.github/instructions/a.instructions.md`, a nested `.github/instructions/sub/` file, `.Cursor/Rules/x.mdc`, a name with a space, a Windows backslash path, MultiEdit; Bash `gh secret set X`, `gh -R o/r secret set X`, `cd x && gh variable set Y`, `sudo gh secret set X`, `GH_TOKEN=x gh secret set X`, `env gh secret set X`, `/usr/bin/gh variable set Y`, `then gh secret set X`. It must stay silent: Write `/r/AGENTS.md`, `/r/.cursor/mcp.json`; Read `/r/.cursor/rules/x.mdc`; Bash `cat .cursor/rules/x.mdc`, `gh secret list`, `gh variable list`, `gh secret delete X`, `echo "gh secret set"`, `rg "gh secret set" docs`, `git commit -m "docs: gh secret set"`. It must still block: `gh secret set X && git push --force origin f` (decision stays deny from `force-push`, not warn), and `git push --force-with-lease origin feature` (pins the deferred behaviour). A last test asserts the two new gate ids are the final two entries of the array, so the ordering rule cannot be broken by a later insertion.
3. `package.json`: add the test file to the `test:security-baseline` script (it also runs the hard-block corpus and parity tests); `tests/test-suite-parity.test.js` requires every test file to be listed in some script.
4. `.changeset/warn-gates-instruction-files-secrets.md`: patch, because it adds warnings only and changes no existing decision.

Verification before ship: `npm run test:security-baseline`; then on an installed release that contains this change, installed with the install.sh route into a project initialised by `thumbgate init --agent claude-code`, send the same JSON to `gate-check`: the warn cases warn and the silent cases stay silent. This is a `gate-check` run, not a live-agent run, and the report will say so.
