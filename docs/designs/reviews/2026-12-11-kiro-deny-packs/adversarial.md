---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-11-kiro-deny-packs.md
doc_sha256: c309d12706b683da077df649783ce2686b4e51d57fe6547ea7e25ba174f00c17
reviewer_run: a55dee0f4ad996100
verdict: GO
blockers: 0
---

# Adversarial design review

Verdict: GO. No Blocker. Verified: none of the three ids is in `DEFAULT_HARD_BLOCK_GATE_IDS`, `BULK_DESTROY_GATE_IDS`, the catastrophic list or the unconditional floor; the `THUMBGATE_HARD_BLOCK_GATES` opt-in exists; `cloud-bulk-delete` covers only S3 rm/rb, gcloud projects delete and az group delete.

## Major, and how each was resolved
1. Global options (`aws --profile p ...`, `cdk --profile x destroy`, `pulumi -s dev destroy`, `yarn cdk destroy`) evaded the first two patterns. Resolved: patterns allow global options and `yarn`, `pnpm dlx`, `npm exec` runners; test rows added. `npm run destroy` stays a documented limit.
2. The Python reverse-shell signature missed the realistic `s.connect(("host",port))` payload. Resolved: the quote exclusion was dropped; a realistic payload is a must-match row.
3. `reverse-shell` false-positive claim unmeasured; unanchored matching fired on commit messages, echo, grep and `/dev/tcp` health probes. Resolved: `nc`, `ncat`, `socat`, `bash -i >&` and `mkfifo` signatures now require the command-start prefix; the `/dev/tcp` signature requires a redirect before it; must-pass rows added for all four neighbours. Measurement is covered by the Rollout section.
4. The warn-by-default test sliced source text. Resolved: it now uses `DEFAULT_HARD_BLOCK_GATE_IDS`, `isDefaultHardBlock` and `isNeverUnblockable` from the engine exports.
5. Default-posture rationale inconsistent (`terraform destroy` blocks by default) and unlinked. Resolved: Alternatives links the decision doc and the engine comment and states the asymmetry is deliberate and temporary.
6. No success metric or exit plan. Resolved: a Rollout section sets a measurement, a promotion criterion and a removal rule.

## Nit
Stale test header, prefix wording, signature list, AWS coverage subset, newline and quoted-separator limits, Files list missing the changeset, loose CWE tag. Resolved or recorded in Risks; the CWE tag copied from `terraform-destroy` is accepted.
