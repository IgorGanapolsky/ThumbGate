---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-28-adapter-baseline-parity.md
doc_sha256: 5d42a26a1fa664943d764767fc15551ce02276a79895e8831d525b9312ea1875
reviewer_run: abb13d6c9d85113a7
verdict: GO
blockers: 0
---
# Adversarial review (third round; round 1 and 2 were NO-GO with the Blockers below)

Round 1 Blocker: code mode dropped the whole-snippet check. Fixed: `finalVerdict` runs on the whole snippet first.
Round 2 Blocker: the global lookahead in `SHELL_MUTATION_RE` stopped `sed -i.bak` and `perl -pi.bak` being read. Fixed: the lookahead sits only on the bare-command alternation; tests cover both forms in Pax and Kiro.
Round 2 Majors fixed: the 50-call cap now fails closed with its own gate id; Python escapes and r/b/u prefixes are handled; repeated literals are checked once; alternatives, rollout, SDK permission behavior and per-host ask semantics are written down.
Round 3: no Blocker. Majors: literals were not run through self-protection (fixed afterwards: each literal now meets `selfProtectReason`; test added), the gate id mismatch in the doc (fixed), unread literal forms (f-strings without placeholders, keyword orders, backslash-newline) are listed as limits, and the Pax loop has no deadline (stated, follow-up). The reviewer had no shell and did not run tests; the Freehand and SDK failing-before claim was checked by this session (2 failures on the old code).
Verdict: GO
