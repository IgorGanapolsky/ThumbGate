---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-08-person-only-break-glass.md
doc_sha256: 68d26c81c964814ceec20282848cf1eed2ca21e6b6754f1bb46a256d885b47d3
reviewer_run: a2909dc92d768b30c
verdict: GO
blockers: 0
---

Reviewed the first committed revision (hash above). No Blockers. Findings and resolution in the later revisions:

## Major

1. "The two lifts the floor honours" was ambiguous. Resolved: Terms now defines grant and lift and names both kinds break glass produces.
2. 5870 and 5839 history was unexplained. Resolved: Terms states what each was and why 5839 was closed.
3. Why an agent cannot forge the hook payload was not justified. Resolved: Terms and Non-goals now say the harness normally produces it and an agent can imitate it (subcommand, child session).
4. The accepted chat forms were a dense regex. Resolved: Plan step 1 lists accepted and rejected examples.
5. The environment-marker list was unexplained. Resolved: Plan step 2 names the tool that sets each marker and says a terminal that inherited one can unset it (README).
6. The floor-rule prose was hard to follow. Resolved: Plan step 3 was rewritten around the CLI's first-argument dispatch, with an explicit allowed and refused list.
7. The deny message was unspecified. Resolved: Plan step 3 states it is the gate's existing "protected file" text and where the guidance lives.

## Nit

Bare PR numbers, `test:false-blocks-noise` unexplained, hook-settings files unnamed, Detailed Implementation Plan overlapping Plan. Resolved except the overlap, which is accepted (the Plan is the why, the Detailed plan the build order).
