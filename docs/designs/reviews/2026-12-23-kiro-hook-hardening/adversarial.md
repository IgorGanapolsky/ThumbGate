---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-23-kiro-hook-hardening.md
doc_sha256: a0bd1d48d9e2bf6587ff07c360fb10abd9905577cda32a84ba96290119abe5e0
reviewer_run: ac877e1a3a39c2d3b
verdict: GO
blockers: 0
---

This round reviewed the revision that made stepping aside depend on the first time a session is seen, with the working-tree code, read-only. No Blockers. It said a Kiro session can be left with no gate by the sequences in Majors 1 to 3, all resting on unverified Kiro behaviour. Findings, summarised from its report, with how each was resolved:

**Major**

1. "Present at session start" is really "present at first sighting": a copy added between launching Kiro and the first hook call, a resumed session, or a deleted record can silence the global gate. Accepted, and now stated plainly in Risks and the README: the record is made before the agent's first tool runs, so the agent cannot cause it. Never stepping aside was weighed and rejected (Alternatives): the gates engine consumes a verified admin approval on first use.
2. The record is per folder and session, so a later folder (a nested repo) counts as a fresh start. Fixed: one record per session id holding the first folder; the global hooks step aside in no other folder. Tested.
3. A repository file can satisfy `projectHookCovers` without being a hook Kiro would run properly. Fixed: it now needs file version `v1`, `enabled` absent or true, and no timeout under 10 seconds. Tested.
4. The store protection misses whole-folder deletes written with the full home path, after `cd` home, or with a quoted `$HOME`. Fixed in `namesKiroStore`, and tested.
5. `holds off` reports success while this folder's holds in the older per-name store stay. Fixed: the command now names that store and says its holds are unchanged; README says so. Tested.
6. Alternatives never weighs stepping aside. Fixed: three alternatives added with reasons.

**Nit**

One thumb once needs a session or prompt id: now said. Home-folder `release` also reaches `~/.thumbgate`: now said. The hold message names `npx thumbgate holds release` although npm is frozen: it is the shared hold message used by every agent, outside this change, and left as it is.
