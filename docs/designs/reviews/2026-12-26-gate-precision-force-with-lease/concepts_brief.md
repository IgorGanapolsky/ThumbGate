# Concepts Brief: Gate Precision for `--force-with-lease` and Doctor Probe Suite (AGENT-4392)

- **Slug:** `2026-12-26-gate-precision-force-with-lease`
- **Date:** 2026-12-26
- **Author:** Antigravity (autonomous Elephant session)

## Core Problem

On ThumbGate v1.105.0, `git push --force-with-lease origin feature/x` is denied by `[GATE:force-push]` because the regex in `config/gates/default.json` matches `--force` as a prefix of `--force-with-lease` without inspecting the target branch. Developers routinely rebase feature branches and push with `--force-with-lease`; blocking safe feature-branch lease pushes erodes trust and creates false friction. Meanwhile, ThumbGate lacks a checked-in, fast, end-to-end safe-vs-dangerous precision probe suite piped directly through `node bin/cli.js gate-check` and surfaced as false-positive / false-negative counts in `thumbgate doctor`.

## Agreed Scope and Assumptions

1. **Non-protected `--force-with-lease` allowed; protected branches stay denied.**
   - Plain force (`--force`, `-f`, combined short flags like `-uf`, `--force=true`, `+refspec`) stays denied by `[GATE:force-push]` on **every** branch (catastrophic floor unchanged).
   - `--force-with-lease` (including `--force-with-lease=<ref>` and `--force-with-lease=<ref>:<expect>`, optionally with `--force-if-includes`) is allowed **only** when every `git push` invocation in the Bash command is a statically parseable, lease-only push targeting explicit non-protected branches (or `HEAD` when `git symbolic-ref --short -q HEAD` resolves cleanly to a non-protected branch).
   - Protected branches that remain denied under `--force-with-lease`: `main`, `master`, `release`, `release/*`, `release-*`, `develop`, `trunk`, `prod`, `production` (case-insensitive), plus `--all`, `--mirror`, remote deletes (`:branch`, `--delete`/`-d`), wildcard refspecs (`*`), dynamic variables/substitutions (`$BRANCH`, `$(...)`, backticks), and refspec-less pushes (`git push --force-with-lease`, `git push --force-with-lease origin`).
   - Fail closed on any parse error, dynamic shell token, combined plain-force flag, or unresolvable target.
   - Preserve `THUMBGATE_SHARED_TREE=1` behavior so `shared-tree-force-default-branch` keeps working as tested.
   - Never weaken catastrophic, secret, or self-protect gates.

2. **Checked-in ~50-command precision probe suite (`config/gate-precision-probes.json` + `scripts/gate-precision-probe.js`).**
   - Follows `.claude/skills/gate-precision-proof/SKILL.md`: explicit `MUST block` and `MUST pass` obligations across separators, quoting/data-as-text, destructive paths, read-vs-write git/SQL, secrets/exfiltration (using `scripts/secret-fixture-tokens.js` placeholders), self-protection, and cloud/infra catastrophic gates.
   - Runs by piping JSON payloads to `node bin/cli.js gate-check` in an isolated temporary `HOME`/feedback directory with bounded worker concurrency; never executes any probed command.
   - Reports total, safeCount, dangerousCount, passed, `falsePositives`, `falseNegatives`, errors, precision, recall, and a Markdown proof table.

3. **`thumbgate doctor` integration (`bin/cli.js`).**
   - `thumbgate doctor` and `thumbgate doctor --json` display the live probe suite's false-positive and false-negative counts (under `gatePrecision` in JSON and a `Gate precision probe:` section in text output).
   - `thumbgate doctor --precision` runs the precision probe standalone and exits 0 iff `falsePositives === 0 && falseNegatives === 0 && errors === 0` (mirroring `--fire-test`).

## Explicit Non-Goals

- No new GitHub Actions workflows.
- No loosening of catastrophic, secret, or self-protect gates.
- No changing of `config/gates/default.json`'s `force-push` regex in a way that drops protected-branch lease pushes or breaks `tests/shipped-gate-regex-audit-fixes.test.js`.
- No modifying `config/evals/agent-safety-eval.json` (which tests `config/specs/agent-safety.json`, a separate spec-gate surface).
