---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-16-user-managed-gates.md
doc_sha256: 1aa76881dbd0f3519028eb18c226621a5e1c6c61e745194a77e52cee6d1b9c20
reviewer_run: acd87f491db6e2d1f
verdict: GO
blockers: 0
---

# Implementation-readiness review (fresh subagent, final text)

The reviewer read the final text and the three adversarial summaries and confirmed that every Blocker and Major from rounds 1 to 3 is resolved in the text (project scope via `projectForCapture` and `scope:'project'`; block placement and floor-pass tests; hook deny, self-protect pattern and exit-2 CLI check; regex mitigations; preview labelled approximate; user rules loaded after the lesson-check block; `neverOverridable` for `user-` ids; global rules a non-goal; dashboard project-versus-store check; exact `mcp__` names; head-and-tail window).

Code references checked and found to exist: `loadGatesConfig`, `earnedHardBlock`, `hardDenyKey`, `LEARNED_RULE_STORE_FILE`, `compileGatePattern`, `evaluateBlockingFloor`, `tenantDataScope`, `assertScopedDataPath`, `gateAppliesToProject`, `projectForCapture`, `neverOverridable`, `CONFIRM_WORD`, `shellCallerLooksLikeAgent`, `previewRule`, `recordAuditEvent`, `rules()` and `case 'rules'` in `bin/cli.js`, the "no dashboard disable switch" text, the `/override` handlers, and `tg-sec-agent-self-unblock` (line located by grep only; the rest of `scripts/security-baseline.js` could not be read past the secret-detection gate and is unverified).

Findings, none a Blocker:

- Major 1: the match window has two call sites in `scripts/gates-engine.js` (around lines 4029 and 4811, both through `patternMatchesCommand(regex, text)`, which receives no gate). The implementer must pass the gate or a `windowed` flag to it and window both sites, including the floor pass. Handling: recorded as an implementation requirement; the engine test "head-and-tail window" and the floor-pass overlap test cover both sites.
- Major 2: `recordAuditEvent` has no `rule-change` shape. Handling: implementation requirement; a `rule-change` row uses `toolName: 'thumbgate-rules'`, `toolInput` with the rule id and action only (never the pattern), `gateId` the rule id; `rule-preview` and the consumers named in the tests (deny counts, assurance report, override counters) skip it, with tests asserting each.
- Major 3: `LEARNED_RULE_STORE_FILE` has other consumers and the `default.json` self-protect pattern must stay in step with it. Handling: a test asserts both cover the same file names.
- Nits: a one-line CLI flag table for `edit`, `delete` and `preview`; state that `THUMBGATE_RULES_AS_PERSON=1` is read by the CLI check and lets a person's own shell script pass the hook deny; name the existing override-page render function in `scripts/admin-override.js`; the 100-rule timing test is machine dependent (use a generous threshold). All taken as implementation notes.

Verdict: GO. No Blocker.
