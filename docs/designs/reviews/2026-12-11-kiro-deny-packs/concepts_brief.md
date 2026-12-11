# Concepts brief: Kiro-inspired deny packs

Asked by Igor on 11 Dec 2026: study Kiro Crew's security model and borrow ideas for ThumbGate. No one was available to answer questions, so the assumptions are written here.

- Kiro Crew groups its denied commands into named categories (credential exfiltration, AWS destructive, IaC teardown, reverse shell, pipe to shell, local destructive, SQL, git publish, self protection). We borrow the category idea only, never rule text, code or branding.
- We compared each category with `config/gates/default.json` and the engine. Covered already: IMDS (`sandbox-cloud-identity-read`), reading cloud keys and SSH keys (`secret-exfiltration`, hard block), pipe to shell (`untrusted-pipe-to-shell`), `terraform destroy`, `aws s3 rm`, SQL, git publish. Missing: reverse shell, IaC teardown beyond Terraform, AWS destructive calls beyond S3.
- Standing rule: new gates warn first. Since 1 Dec 2026 a `block` gate only refuses a call if its id is in `DEFAULT_HARD_BLOCK_GATE_IDS`; every other id is downgraded to a warning, and the person opts in with `THUMBGATE_HARD_BLOCK_GATES`.
- Assumption: three gates, one pull request. A posture command is a separate later change.
- Honest limit to say in every message: the patterns read the command text only.
