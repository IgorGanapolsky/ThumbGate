# Kiro Crew security model vs ThumbGate: gap list (11 Dec 2026)

Sources (public, read 11 Dec 2026): kiro.dev/docs/crew/security, the Kiro Crew repository's `docs/architecture/security-deep-dive.md`, and an AWS Builders post on the model. Ideas only. No code, rule text or branding is copied. Numbers below are what those pages say; the docs disagree with each other on layer counts (6 vs 8) and the "137 built-in patterns" figure comes from a third-party article, so we quote none of them as fact.

## What Kiro Crew does

| Idea | Kiro Crew | ThumbGate today | Gap |
|---|---|---|---|
| Deny-command categories | credential exfiltration, AWS destructive, IaC teardown, reverse shell, local destructive, pipe to shell, SQL, git publish, self protection | catastrophic, secret egress, `terraform destroy`, `aws s3 rm`, `kubectl delete`, IMDS, SQL (db-write), git push guards, self-protect | reverse shell, wider AWS destructive, wider IaC teardown (cdk, pulumi, cloudformation, sam) |
| Reading credential files | blocked | `secret-exfiltration` already hard-blocks reading cloud keys, SSH private keys and kubeconfig (found while testing this PR: it blocked the test commands themselves) | none; a planned duplicate gate was dropped |
| Pipe to shell | blocked | `untrusted-pipe-to-shell` (third-author governance) already warns on curl or wget piped to a shell, and denies it with sudo or in strict mode | none; a planned duplicate gate was dropped |
| IMDS block under any IP encoding | yes | yes (`sandbox-cloud-identity-read` covers hex, decimal, octal) | none |
| Category counts and per-category toggles | counts shown in Settings, toggle per category, "disable all built-in denies" master switch | `THUMBGATE_HARD_BLOCK_GATES` lists ids, no categories, no counts | UX: category grouping and counts |
| Posture page | live security posture screen | `thumbgate doctor`, gate stats, enforcement matrix | one posture view: mode per category, always-on list, limits |
| Layer that cannot be disabled | keystone files unreadable and unwritable, IMDS refused, hard denies run before YOLO auto-approve | floors (`UNCONDITIONAL_HARD_FLOOR_GATE_IDS`), self-protect gates, never-unblockable ids | already have it; the posture view should list it |
| Honest limits copy | "regex over the command line, not a shell parser; the OS sandbox is the real fence" | partly (claim-honesty docs) | say it on the posture view and in each new gate message |
| Time-boxed YOLO with audit | duration cap, grace window, audit record or no grant | `thumbgate unblock --ttl`, break-glass | similar; no gap worth a PR |
| Redaction of output | credential patterns masked, streaming redactor | secret scanner on inputs and commits | output redaction is out of scope for a pre-action firewall |
| HMAC-chained audit log | yes | receipts are signed (opt-in ML-DSA), hash-chained decision log | none worth a PR |
| Governance ceiling | policy intersect profile, tightest wins | team policy, shared-tree profile | none now |

## Top items

1. **Deny packs** (this PR): three new declarative gates, warn by default, opt in to block with `THUMBGATE_HARD_BLOCK_GATES`: `iac-teardown`, `aws-destructive`, `reverse-shell`.
2. **Posture command** (next PR): `thumbgate posture` grouping gates into categories with counts, mode (warn or block), the always-on list, and an honest-limits paragraph.
3. Not now: output redaction, per-category toggles in the dashboard, tailnet origin handling.

## Honest limits for every new gate

Patterns read the command text only. A runtime-assembled payload (`eval "$(echo ... | base64 -d)"`) can evade them. They are tripwires that make a mistake loud and logged, not a sandbox.
