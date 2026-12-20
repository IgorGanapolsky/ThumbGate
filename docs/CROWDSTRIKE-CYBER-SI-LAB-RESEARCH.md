# CrowdStrike Cyber Superintelligence Lab research applied to ThumbGate

Source hub: https://www.crowdstrike.com/en-us/about-us/cyber-superintelligence-lab/research/

These checks run inside the shipped security baseline (`scripts/security-baseline.js`) on every PreToolUse call. They are deterministic, offline and make no model calls. Regression tests: `tests/cyber-superintelligence-research.test.js` (part of `npm run test:security-baseline`).

## Mapped publications

| Publication | Finding | ThumbGate check |
| --- | --- | --- |
| [Denying the Worm: Detecting SANDWORM_MODE and the Emerging Class of AI Toolchain Supply Chain Attacks](https://www.crowdstrike.com/en-us/blog/denying-the-worm-sandworm-mode-and-ai-toolchain-supply-chain-attacks/) | Dead switch: `find ~ -type f -writable -user $USER -print0 \| xargs -0 shred -uvz -n 1` destroys every writable file in the home directory. | Deny `shred`/`srm` of home or personal folders outside the project, and `find`/`ls` rooted at `~`, `$HOME`, a personal folder or `.` after `cd ~` piped to `xargs rm/shred`. Gate `rm-rf-home-or-root`. |
| Same | Propagation injects a `pull_request_target` workflow that runs in the base repository context. | Deny a written `.github/workflows/*.yml` that triggers on `pull_request_target`, checks out the PR head (`head.sha`, `head.ref`, `refs/pull/N/merge`) and then installs, builds or tests. Ask when the head is checked out but nothing is executed. Gate `tg-sec-pull-request-target-exec`. |
| [Hidden in the Weights: Supply Chain Risk from Backdoored LoRA Models](https://www.crowdstrike.com/en-us/blog/supply-chain-risk-from-backdoored-lora-models/) | Code backdoor "rewrites import pandas into a look-alike package" (`import pandas2 as pd`) in generated code. | Ask when a Write/Edit, or an `echo`/`printf`/`cat` heredoc redirect, puts a look-alike or known-malicious package into a Python/JS source file, `requirements*.txt`, `pyproject.toml`, `Pipfile` or `package.json` dependencies. Node and Python stdlib modules and scoped npm packages are skipped. Gate `tg-sec-lookalike-import`. |

## Already covered before this change

- `git config --global init.templateDir ~/.git-templates` (SANDWORM_MODE persistence) was already denied by `tg-sec-git-config-persistence`.
- Rogue MCP server registration in `~/.claude.json` was already denied by `tg-sec-agent-config-write`.
- `pip install pandas2` was already asked by `tg-sec-typosquat`; the gap was the import written into generated code.

## Not covered

- The sibling PRs for the sequence composition guard and the MCP tool-chain guard cover "Request, Aggregate, Bypass" and MCP tool poisoning separately. This change does not touch those files.
- Reading password-manager CLIs in list mode (`op item list`, `bw list items`) and local message databases is still allowed; those are left for a separate precision review.

## False-positive check

Every tracked `.py`, `.js`, `.ts`, `.json`, `.txt`, `.toml` and workflow file in this repository (2,813 files) was evaluated as a Write. No file raised the look-alike import finding. One workflow, `.github/workflows/dependabot-automerge.yml`, asks because it checks out the Dependabot PR head under `pull_request_target`; it does not run code from that checkout, so it asks instead of denying.
