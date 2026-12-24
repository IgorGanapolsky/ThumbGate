---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-23-kiro-hook-hardening.md
doc_sha256: 3365827be727e27449bb87ac812c7d08c5898c50e1175c826ed844b6693ee537
reviewer_run: a42e6d7b95afcf4d1
verdict: GO
blockers: 0
---

Reviewer read the doc and the working-tree code, read-only. An earlier round on a previous revision (run aaf5f478c6972008a) was NO-GO: a store keyed on the repository root could replace a subfolder's own store. The design was narrowed to one store per opened folder, and this round reviewed that. Findings, summarised from its report, with how each was resolved:

**Major**

1. A project copy appearing mid-session (by the person, the agent or `git pull`) can switch the global hooks off before Kiro loads it. Accepted for the draft: stated in Risks, and the live run must check that a force push is still refused, else stepping aside changes before the PR leaves draft.
2. The documented `thumbgate compass` check shows nothing for global stores. Resolved: the README scopes that check to project hooks and says where to look otherwise.
3. Only `thumbgate holds` finds Kiro-store holds; the dashboard, `unblock holds` and doctor do not. Accepted: stated in Risks and the README.
4. `thumbgate uninstall` is not the undo for `--global`. Resolved in the doc and README.

**Nit**

1. State the 6909 merge contract and test `holds off` live: added.
2. Some plain reads of a store are refused: accepted trade-off.
3. README overstated the protection: qualified.
4. A store may not be identifiable from its log: accepted, with the hashes trade-off.
5. `holds` no longer reaches another agent's folder-name store once a Kiro store exists: added to "Split data".
6. `--dry-run` message and no hook-level test for `THUMBGATE_FEEDBACK_DIR`: the test gap is an accepted trade-off; the dry-run message is left as is.
