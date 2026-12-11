---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-11-standards-presets.md
doc_sha256: ce5364b44c5c19ab56b2aeea903c2d5598756ed628857dc7fabc11252f8c72c5
reviewer_run: a1f164e8b9ddca4b4
verdict: GO
blockers: 0
---

# Adversarial design review, round 1 (revision 1 of the doc)

Checks the reviewer ran: confirmed built-in ids `iam-policy-change`, `force-push`, `loop-abuse-prevention`, `secret-egress`, `supply-chain-dep-add`, `rm-rf-home-or-root`, `terraform-destroy` in `config/gates/default.json`; confirmed the extra-gates loading code (non-hardDeny extra gates run after built-ins, first match wins, a bad file only logs a warning); confirmed `force-push` is on the default hard-block list and `iam-policy-change` is not. It could not verify the OWASP 2026 numbering. No Blockers; seven Majors, resolved in revision 2 as follows. (Author's note: the reviewer did not find a gate for "reading cloud identity"; `sandbox-cloud-identity-read` exists in `config/gates/default.json`, so the finding is read as "the doc did not name it", which revision 2 fixes.)

## Major

1. LLM01, LLM04, LLM06 and LLM10 `partial` labels are under-specified or misleading; `loop-abuse-prevention` only matches the literal word "loop N"; `std-run-fetched-output` is about downloads, not model output. Resolved: LLM06 and LLM10 are now `not-covered` with reasons; LLM01 names `sandbox-cloud-identity-read` and `std-run-fetched-output`.
2. `std-run-fetched-output` is shadowed by `deny-network-egress` for realistic unlisted hosts, making the proof artificial. Resolved: section 2 states the shadowing, a second proof sample asserts which gate is reported for an unlisted host, and the crosswalk counts the preset gate only where it is the reporting gate.
3. The self-protection claim is not backed: `self-protect-config` does not cover `~/.config/thumbgate/extra-gates.json` or a preset command. Resolved: claim removed; section 5 has an abuse analysis (no new reach, bounded to warn gates, widening self-protection is a separate protected-path review).
4. Regex cost asserted, not shown; JavaScript regexes are not linear-time by default. Resolved: bounded scans (`{0,600}`), several hostile shapes per pattern in the timing test, and a note that extra gates run last.
5. Alternatives omit the closest existing mechanisms (a rule pack, an env-opt-in profile). Resolved: added with trade-offs, and a fallback if the command proves risky.
6. Damage to the user's file only partly specified (missing `gates` key, missing folder, symlink, concurrent runs, hosted scope ignoring the file, formatting loss). Resolved in section 5.
7. Provenance of OWASP and NIST data (titles "read from the repository" but sources list the site; 2026 numbering differs from 2025). Resolved: both sources listed, risk added, MANAGE 2 hedged in its note. NIST category count of 19 was confirmed correct by the reviewer.

## Nit

- `std-env-dump` is easy to evade: stated in the table. FTC/SEC claim cites a private note: left as a Risks pointer, no public claim depends on it. Built-in `compliance` tags (such as `OWASP-A10`) are ignored by this feature: stated in section 1. `reviewBy` stays a warning only. Ids `secret-exfiltration` and `claim-verification` appear in notes only and are recorded under Accepted trade-offs.

VERDICT: GO
Blockers: 0
