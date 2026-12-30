# Warn on agent-instruction rule files and repository secret writes

## Problem

Two actions seen in Dec 2026 agent-incident reports pass the default gates with no signal, checked by probing installed release 1.107.2 with `gate-check`:

1. An agent creating agent-instruction files that other agents then obey: `.cursor/rules/*`, `.windsurf/rules/*`, `.github/copilot-instructions.md`, `.github/instructions/*.instructions.md`. The Adversa Dec 4 2026 roundup lists a worm that planted `.cursor/rules` files (Miasma).
2. An agent running `gh secret set` or `gh variable set`, which changes what a repository's CI can read or run.

Both start as warnings. A warning adds a line the agent sees and is logged; it never blocks.

A third item, allowing `git push --force-with-lease` on feature branches (today hard-denied by the `force-push` gate because its `--force` pattern has no word boundary), was in the first draft of this design. The adversarial review found that loosening it is unsafe as drafted (see Deferred). It is not part of this change.

## Goals and non-goals

Goals: a visible signal for the two actions; zero new hard blocks; a measurable noise bar.
Non-goals: changing any deny or ask decision; covering writes made through shell redirects; covering AGENTS.md, CLAUDE.md and GEMINI.md (agents edit those daily).

## Proposed design

Two declarative gates in `config/gates/default.json`, both `action: "warn"`:

| Gate | Matches | Does not match |
| --- | --- | --- |
| `agent-instruction-file-write` | Write/Edit/MultiEdit/NotebookEdit of a path ending in `.cursor/rules/<anything>`, `.windsurf/rules/<anything>`, `.github/copilot-instructions.md`, or `.github/instructions/<name>.instructions.md`, at any depth | `.cursor/mcp.json` (already handled as agent config by the security baseline, which owns it), AGENTS.md, CLAUDE.md, GEMINI.md, other `.cursor/` files |
| `gh-secret-variable-set` | Bash `gh [global flags] secret set` and `gh [global flags] variable set`, including after `-R owner/repo`, after `&&`, `;` or a pipe | `gh secret list`, `gh secret delete` (already ask in the baseline), `gh variable list` |

Warn means: the engine logs the finding and adds the message to the tool result as context; the call still runs. Declarative gates and the security baseline are evaluated separately by `gate-check`; neither can lower the other's decision, and these two gates only ever warn, so no precedence question arises.

Known limits, accepted: a write made through Bash (`cat > .cursor/rules/x`, `tee`, `sed -i`) is not warned; `gh api -X PUT .../actions/secrets/NAME` and secret writes through wrapper scripts are not warned. Stronger enforcement is a later design.

Noise bar and rollback: this repository's own rotation code legitimately runs `gh secret set`. If the daily threat check or a field report shows more than 5 warnings per active repository per week that the person calls harmless, change `action` to `log` in a one-line PR.

## Deferred: force-with-lease

Adversarial findings to resolve before any lease loosening (kept here so the work is not lost):
- `git push --force-with-lease origin HEAD` while on main, glob refspecs (`refs/heads/*:refs/heads/*`), `release/*`, `-o x` / `--repo X` shifting the parsed remote, and dynamic words are not recognised by the baseline's refspec check, so exempting lease from the declarative gate would open them.
- `protected-branch-push` already hard-denies a lease push to main, master or develop, so the baseline's "ask" for main is not reachable there.
- Four tests pin today's behaviour: `tests/shipped-gate-regex-audit-fixes.test.js` (line 96), `tests/force-push-inert-text.test.js`, `tests/default-hard-block-corpus.test.js`, `tests/security-baseline.test.js` (line 103); and `on-demand-careful-mode` also matches lease.
- A safe form allows lease only when the destination is a literal branch name outside the protected list, with no `HEAD`, `@`, glob, empty or dynamic word. That needs its own design.

## Alternatives

- Make both gates ask. Rejected: first rollout is a warning to keep false blocks low.
- Include AGENTS.md, CLAUDE.md, GEMINI.md. Rejected: too noisy; residual risk acknowledged.
- Put these in the security baseline. Rejected: the baseline decides ask/deny; a pure warning belongs in the declarative layer where `env-file-edit` already lives.

## Files

1. `config/gates/default.json` (protected gate-logic path): add the two warn gates.
2. `tests/lease-and-warn-gates.test.js` (new): runs the declarative gates through the same evaluator the existing warn-gate tests use. Must warn: Write `/r/.cursor/rules/x.mdc`, nested `/r/pkg/.cursor/rules/a/b.mdc`, `/r/.github/copilot-instructions.md`, `/r/.github/instructions/a.instructions.md`, Bash `gh secret set X`, `gh -R o/r secret set X`, `cd x && gh variable set Y`. Must stay silent: Write `/r/AGENTS.md`, `/r/.cursor/mcp.json`, `/r/.cursorrules.txt`, Bash `gh secret list`, `gh variable list`, `gh secret delete X`. Also asserts no decision other than warn is produced and that the existing `force-push` gate still denies `git push --force-with-lease origin feature` (pins the deferred behaviour).
3. `package.json`: add the test file to the `test:security-baseline` script (it also runs the hard-block corpus and parity tests); `tests/test-suite-parity.test.js` requires every test file to be listed in some script.
4. `.changeset/warn-gates-instruction-files-secrets.md`: patch, because it adds warnings only and changes no existing decision.

Verification before ship: `npm run test:security-baseline`, then probe an installed release build with `gate-check` JSON in a project initialised by `thumbgate init --agent claude-code`: the Write and `gh secret set` cases warn, the silent cases stay silent.
