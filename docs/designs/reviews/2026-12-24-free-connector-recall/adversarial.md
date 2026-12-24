---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-24-free-connector-recall.md
doc_sha256: 814da7607078ad759a42b326b3bb6e2f6d35dc885b536be0ded3914c52fd512c
reviewer_run: ace876eba4b2ca15a
verdict: GO
blockers: 0
---
# Adversarial design review (second round, fresh subagent; the first round was NO-GO with 2 Blockers, both fixed in revision 2)

First round (revision 1, NO-GO): B1, a free recall result would still carry the checkout link from `buildRecallResponse`; B2, the doc called recall read-only though it writes provenance and cache files. Revision 2 added `adapters/mcp/server-stdio.js` to Files, the tail removal and the write declaration.

Second round result: no Blocker. Verified closed by the reviewer: cross-tenant reads (contextfs root is the caller's tenant dir and path-asserted); no checkout/pricing link left in refusals, recall result tail, consent page or tool descriptions; Pro, operator and reviewer behavior unchanged.

Major findings and how revision 3 resolved each
1. Files list named `docs/connectors.html`, which does not exist; the real file is `public/docs/connectors.html`, which has no free-plan text. Resolved: Files and Plan now name `public/docs/connectors.html` and say a new section is written; `public/connectors.html` is not edited.
2. Write declaration incomplete (namespace dirs, packs.jsonl, tool-call log) and `recall` is registered `readOnlyHint: true`. Resolved: full write list in Problem; the annotation question was re-decided after the readiness review: `recall` stays `readOnlyHint: true` (changing it breaks an annotation test, shifts OAuth scope and removes the tool from the reviewer key), the writes are disclosed in the free description and listed under Accepted trade-offs; a test checks written files are under the tenant dir.
3. Unbounded storage and read cost. Resolved: accepted with a number (about 13 MB per account per year) under Risks.
4. "The server has already decided" not true for keys with an unusual plan. Resolved: wording corrected; existing gap recorded as out of scope; tail removal explained.
5. Refund uses the release-time day. Resolved: the reservation stores its day and the refund uses it; test added.
6. Argument bounding under-specified. Resolved: allowlist of `query` (cut at 500) and `limit` (integer 1-5, else 5); other keys dropped.
7. Tool description would burn the quota. Resolved: free callers get an adjusted description via `the tools/list handler (hostedToolSpec is not caller-aware)`.
8. Public-claim sweep incomplete. Resolved in the Plan: only `public/docs/connectors.html` changes; the local-tier pages (including the generated blocks in pricing.html and llm-context.md) are listed as reviewed and unchanged, with a follow-up for the generated facts; the 2026-12-22 free-key design gets a supersession line.
9. Test list gaps. Resolved: tests for text across tools/list, consent page, free-key body, rollover refund, file locations, annotation; `tests/mcp-oauth-sso.test.js` added to Files.

Nits taken or accepted: CUJ 4 wording (refused with the new link-free message); `capturesPerDay` stays with `recallsPerDay` added; the choice of 3 is a judgment, not telemetry-backed, and the doc says so.

Original reviewer verdict: GO
