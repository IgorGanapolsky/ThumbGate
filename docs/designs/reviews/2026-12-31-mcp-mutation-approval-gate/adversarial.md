---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-31-mcp-mutation-approval-gate.md
doc_sha256: d112a683fb72fe83230dcdd2beb267ea1a6e75ca452b504aa60bfdf30e52111e
reviewer_run: c3fd6128-ad4b-4e4d-81e9-afd0b8a4c918
verdict: GO
blockers: 0
---

Audited against `vendor/elephant-goldfish-model/resources/document_standards/feature-spec-standard.md` and the linked implementation files under `/tmp/tg-wt-fix-6740/`. Standard compliance (Problem Statement, Goals/Non-Goals, Proposed Architecture, Alternatives Considered with concrete trade-offs, and Risks & Limits) is satisfied. All verified architectural assumptions hold up against the repository (including the 68 `readOnlyHint: true` tools in `scripts/tool-registry.js`, `ctx.shellDirs` tracking in `scripts/security-baseline.js:1007-1033`, `hook-pre-tool-use.js` canonicalization divergence via `scripts/harness-tool-names.js:65-75`, POSIX `O_NONBLOCK` FIFO handling, and Node.js `-p`/`-e` CLI option semantics).

### Major

1. **Secondary method-segment dual verbs with modifiers bypass Step 2–3 classification** (`docs/designs/2026-12-31-mcp-mutation-approval-gate.md:30-31`, `src/mcp-writeguard.js`): Splitting `baseName` on `/[.:/]+/` and checking only `segmentHeads` misses read-prefixed dotted methods whose second segment has a leading modifier before a dual verb (e.g. `get_item.bulk_archive`, `get_item.auto_merge`, `list_items.batch_close`).
   - **Resolution (R13):** Applied non-read-head dual-verb checks to every non-first method segment (`segIdx > 0` where `!READ_HEAD.has(seg[0])`) in Steps 2 and 3, while keeping single-segment noun-object reads (`list_purchase_orders`, `get_workflow_run`) unaffected.

### Nits

2. **Preserve `bashRunsGuardedThumbgateCommand` exported boolean contract** (`scripts/gates-engine.js:5301,5505`, `tests/break-glass-person-only.test.js:132,156`): Keep boolean return and use an internal kind classifier for the `mcp-approve` hint.
   - **Resolution (R13):** Specified boolean return preservation and internal kind-classifier helper at `line 5505`.
3. **Minor CLI parser & session-ID edge cases** (`scripts/mcp-mutation-approval.js`, `scripts/unblock.js:232,255`): Guard trailing missing option values with exit `2`; check standalone `--help`/`-h` before `shellCallerLooksLikeAgent`; check `typeof v === 'number' && Number.isFinite(v)` for numeric `0`; use explicit index `for` loop in `canonicalize` for sparse arrays.
   - **Resolution (R13):** Incorporated all four details into Plan §3.
4. **Own-property access in `extractAnnotations` & `input_schema` parity in `scanTool`** (`scripts/mcp-pin.js:30,46,61`).
   - **Resolution (R13):** Incorporated `ownGet` and `tool.inputSchema || tool.input_schema` into Plan §1.
5. **Direct `adminOverride.grantOverride` API parity** (`scripts/admin-override.js:102,322`).
   - **Resolution (R13):** Added `/^tg-sec-mcp-mutating$/i` refusal to `grantOverride` (`line 102`) in Plan §4 and Files.
6. **Minor line-number drift in citations** (`gates-engine.js:5232`, `security-baseline.js:3390,3419,3486`, `mcp-pin.js:307,310`, `secret-approve-once.js:191-193`, `hook-pre-tool-use.js:752`, `tests/mcp-pin.test.js:104,115`).
   - **Resolution (R13):** Updated all six line citations in the design doc.

Blockers: 0
Verdict: GO
