---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-11-standards-presets.md
doc_sha256: ce5364b44c5c19ab56b2aeea903c2d5598756ed628857dc7fabc11252f8c72c5
reviewer_run: a396e28b0b36edb31
verdict: GO
blockers: 0
---

# Comprehension review, round 1 (revision 1 of the doc)

The reviewer paraphrased every section and found no Blockers. Its findings, with how each was resolved in revision 2.

## Major

1. The section 1 example lists three gates for LLM03 but one proof sample, contradicting the "every gate needs a proof" rule. Resolved: the example now carries a concrete command and a sentence says the example is shortened and a real control has one proof per gate.
2. Planned statuses in section 3 name no gate ids for LLM01, LLM04, LLM10 and part of NIST MANAGE 2; LLM10 has no rationale. Resolved: section 3 now lists exact ids per control, and LLM10 and LLM06 were moved to `not-covered` with reasons.
3. `thumbgate preset` left cases undefined (non-warn library gate, unknown framework exit code, `--status` output, "exit 0 for the rest", which `std-*` gates a framework installs). Resolved: section 5 now states exit codes (1 for a skipped non-warn gate, 2 for unknown framework), the `--status` lines, and section 3 names the exact gates each preset installs.
4. Gate names inside `note` text are not validated, so they can rot. Resolved: a test fails if a note names a known gate id absent from the control's gate list and not marked "not counted".
5. `std-env-dump` and `std-sudo` firing rules imprecise. Resolved: the table now says which forms fire (`env | grep X` and `env > f` fire; `printenv HOME` does not) and what is accepted for `sudo`.

## Nit (recorded, partly addressed)

- Undefined terms ("Law 12", hard-block list, `layer`, audit trail, rule packs, `gate-stats`, `gate-check`): terms paragraph already names several; the rest are left to their linked files.
- `--json` count shape, the OWASP source mismatch (README versus site page), literal "..." in a proof sample, and how skipped gates are listed: fixed in revision 2 (sources now list both URLs, concrete sample command, "skipped (already defined by you)" output).
- Whether `note` and `why` texts are scanned for the banned words: the test scans the whole command output, which includes them.

VERDICT: GO
Blockers: 0
