---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-23-checkout-visit-facts.md
doc_sha256: 683f9e84f4cbb6c44b3e6b59fb4241b216430d89a322efd4bd4c6dec99f4fefa
reviewer_run: a321912b258a4be44
verdict: GO
blockers: 0
---

A new subagent running the vendored `implementation_readiness.md` persona read the final text, the adversarial report and the code. No Blocker and no Major.

It confirmed every Blocker and Major of the three adversarial rounds is resolved in the final text, that the named functions, call sites and the only three token requesters are right, that callers cannot inject the new keys, that the maximum is 41 metadata keys, and that it found no existing test that would break and is missing from the Files list.

Nits, handled in the build so the reviewed text stays unchanged:

1. **Who packs, and what `openVisitFacts` returns.** Built as suggested: `issue` packs, a word not in the list packs as `unknown`, `openVisitFacts` returns the five digits or an empty string on any failure, and the key label is `checkout-visit-facts-v1`.
2. **The package size limit bites from the first edit.** The ceiling is raised in the same change, number and message, with a dated comment.
3. **Some visible wording is left open.** The label reasons, the privacy bullet, its version (1.3.2) and the changeset (`patch`) are in the diff for review.
4. **Tests are grouped by theme, not by file.** The confirm page is tested in `tests/checkout-human-gate.test.js`, the webhook in `tests/billing.test.js` and the owner list in `tests/admin-checkout-log.test.js`.
5. **Phasing.** One pull request, so the privacy text goes live with the collection.
