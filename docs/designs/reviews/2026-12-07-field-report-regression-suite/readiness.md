---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-07-field-report-regression-suite.md
doc_sha256: 29c62e2d6cef5acf0e40f72b5a59cedfc29d66fd9a8fd3dc9c0d8f261da70fab
reviewer_run: subagent:c5fd99a3b0f9
verdict: GO
blockers: 0
---

Reviewer report, copied as delivered (fresh subagent; it read the final doc, whose hash is above, and the code on the branch):

Implementation-readiness review of docs/designs/2026-12-07-field-report-regression-suite.md. I compared the doc with scripts/send-gate.js, gates-engine.js, probe-storm-gate.js, action-lesson-filter.js, lesson-hook-relevance.js and feedback-loop.js. I also read tests/field-report-regression.test.js, tests/fixtures/field-reports/sessions.json, publish-npm.yml and package.json, and the MCP reviewOrigin mapping in adapters/mcp/server-stdio.js. I did not run the tests.

**Verdict: GO.** I found no Blocker. There is one Major (a false security claim) and four Nits.

**Prior Majors**
- **Probe-storm recon signal:** Resolved. The code in probe-storm-gate.js drops only own-advisory prefixes, so reads that trip real guards still count. The positive-control test covers reads, and the "observe still counts some reads" item is under Accepted trade-offs.
- **Lessons on reads:** Resolved. `fitsAction` passes `termsOnly` to `lessonSharesAction`, and the code matches the doc. The loss of loosely related lessons is recorded as an accepted risk. The test is not vacuous: its loose-word case would pass without `termsOnly`.
- **Vacuous storm check:** Resolved. Sessions have an end-to-end `stormLines === 0` assertion. There is also a unit-level positive control and a pinned `lessons-learned-exfil` case.
- **Dead contradictionFlag data:** Accepted. The flag is stored and returned (feedback-loop.js:2036-2037). The lack of a listing surface and un-prune is recorded under Accepted trade-offs and follow-ups.
- **Narrow block-claim oracle:** Resolved. The doc lists the regex, and it matches the test's regex exactly. The doc also adds the "advice, not a block" check on every hold advisory.
- **MCP reviewOrigin:** Resolved. The doc matches server-stdio.js:1190-1191, where an agent-relayed thumb without the tag is `automated`. The prune-only-`imported` rule follows from that.
- **Fixture schema:** Mostly resolved. The doc now lists the step keys `tool`, `input`, `thumbsDown`, `expect`, `contextMatches`, `contextForbids` and `repeat`, and the `{i}` substitution. The step contents are still thin (see the Nits).
- **Egress header and path channel:** Only partly resolved. The path channel is recorded as accepted, but the header claim in that trade-off is wrong (see the Major).

**Major**
1. **The egress trade-off says header values "add nothing", which is false** (doc line 83; gates-engine.js:3706).
   - The User-Agent allowlist is not a fixed set. The regex `[A-Za-z][\w.-]{0,24}\/[\d.]{1,12}` accepts a free-form product name of up to 25 characters (letters, digits, `_`, `.`, `-`) followed by `/` and up to 12 digits or dots.
   - A string like `sk-live-abc123XYZ/1` therefore passes. That sends roughly 35 characters per request to any host, with mixed case and digits, which is wider than the "60 lowercase letters" bound the doc states.
   - The test rejects `my-secret-token-value` only because it has no `/`. It does not test `my-secret-token-value/1`.
   - The doc's description, "single product token (`name/digits.dots`)", also does not give the name charset or length limit, so an implementer would have to choose them.
   - Fix: either state the exact pattern and add the User-Agent name bytes to the accepted trade-off, or restrict the name (for example to the literal tokens `curl` and `Wget`). Add a rejecting test for a `name/1` case.
   - A related point: the HEAD and `http_code` branch (gates-engine.js:3722-3723) accepts any host and any no-query path. The "about 60 letters" bound applies only to the health-URL branch. This behaviour predates the change, but the trade-off text should say so.

**Nits**
1. **Test wording contradicts the design.** The invariant-2 test title ("ThumbGate advisories and read-only calls never count toward probe-storm") and the file header comment (line 7) say read-only calls never count. The design and the positive control say reads that trip real guards do count. Reword both to "own advisories and hygiene gates".
2. **The hard-block claim is checked only at `send-gate.evaluate`.** The doc says a separate test confirms the hard-block text still says the call is held. That test checks `r.message` from `send-gate.evaluate` for `held|refused`. It does not drive the engine with `THUMBGATE_HARD_BLOCK_GATES=thumbs-down-hold`. Add one engine-level case, or reword the doc.
3. **Fixture and test-helper detail is not in the doc.**
   - The doc names the three sessions in prose but not their steps. The commands that must create the hold (`node scripts/notify-all.js --send`), the `cd /tmp/work-{i}` repeat of 12, and the `gh api` and `cd /tmp` forbid patterns are not given.
   - It does not give the `hook-auto-capture` payload (`prompt`, `session_id`, `cwd`) or say that `contextMatches` and `contextForbids` are case-insensitive. It names the session id only as "one fixed session_id" (the code uses `field-1`).
   - It does not say that `id` and `report` are required fields (the test title uses `report`), or that the top-level `note` is allowed.
   - The doc says "12 distinct reads" but omits the 12 `cd` repeats. An engineer can recover all of this from the "fails on base" step, but a zero-decision reader could not write it from the doc alone.
4. **Doc wording errors.**
   - §4 ends with "so the rule below prunes nothing but `imported`", but the rule is above that sentence.
   - The follow-ups (un-prune command, flagged-record listing) have no owner or issue reference.
   - The Detailed Implementation Plan omits `.changeset/field-report-fixes-dec7.md` and the invariant tests' filenames. The changeset is listed under Files, and the file exists.

Checked and matching: `deny(gate, message, advisoryMessage)` and `warnOnlyResult` (§1); `isOwnAdvisory` exported with the doc's prefixes (§2); the prefix-segment rules in `isServicePrefixedHealthUrl` (§3); the `imported`-only prune with `contradictionFlag` and `keptReason` (§4); `test:field-reports` in package.json; and the workflow step inside "Run release safety checks" before `npm pack` (§5).

## Author's resolution notes
Major 1: fixed in code without changing the doc text. The User-Agent header is now limited to the literal tokens `curl`, `Wget` or `Mozilla` followed by a numeric version, so the doc's claim that header values add nothing holds; a test rejects `sk-live-abc123XYZ/1`. Nit 1: both test wordings were changed. Nits 2 to 4 are accepted as written. This is the second readiness round: an earlier readiness round (also GO) read a revision whose hash no longer matches, so this report is the one for the final text.
