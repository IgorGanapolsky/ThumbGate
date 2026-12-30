# Repo claim receipt

ThumbGate's backlog preflight script verifies live GitHub open PRs, issues, CodeQL alerts, `main` CI tip status, and PR merge ancestry before any completion claim.

## Sub-features

- `receipt-live`: `--claim-receipt` prints the scoreboard line and verbatim TRUE/FALSE evidence table.
- `receipt-pr-ancestry`: `--claim-receipt --prs <nums>` verifies merge commits are ancestors of `origin/main` without `ENOBUFS`.

## How to get to it (user POV)

- Operator or agent runs `node scripts/autonomous-backlog-preflight.js --claim-receipt` before claiming PRs merged, `CodeQL=0`, or `main` green.

## Driving it with CLI

Preconditions: authenticated `gh` CLI and network access to GitHub, `$TG_PROOF_DIR` created.

- **Run live truth receipt:** run `node scripts/autonomous-backlog-preflight.js --claim-receipt | tee "$TG_PROOF_DIR/repo-claim-receipt.txt"` -> exit code `0`, prints `SCOREBOARD:`, `Checked at:`, and the markdown `| Claim | Verified | Evidence |` table.
- **Run PR drain triage:** run `node scripts/pr-drain-triage.js | tee "$TG_PROOF_DIR/pr-drain-triage.txt"` -> exit code `0`, prints bucket counts and actionable PR rows.

## Gotchas

- Never paraphrase or drop `FALSE` rows from the `--claim-receipt` output.
- CodeQL alerts close only after `codeql.yml` completes on `main`; dispatch `gh workflow run codeql.yml --ref main` after merging a CodeQL fix.
