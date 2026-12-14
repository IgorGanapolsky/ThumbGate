# CrowdStrike Falcon integration — v1.0.0

Date: 2026-12-14 (America/New_York)
Repository: `IgorGanapolsky/ThumbGate`
Status: draft pull request, nothing merged, no version bump
Scope: one optional module, one optional policy-pack format, tests, this document

---

## 1. What CrowdStrike publishes, and what it does not

Everything below was read on 2026-12-14. Where a page is a third-party summary rather than
CrowdStrike's own words, it says so.

| Source | Date | What it actually says |
| --- | --- | --- |
| [Technology Partner Onboarding Overview](https://www.crowdstrike.com/en-us/partners/technology-partners/) (PDF on the partner page) | undated page, read 2026-12-14 | Seven steps: apply → Integration Concept Document (with at least two joint customer references) → partnership introduction call → technical call → build → integration verification and launch → GTM. "If needed, API keys will be provided — additional access to a full-access not for resale NFR license will require use case evaluation and approval." Points partners at the FalconPy wiki and CrowdStrike GitHub. |
| [Technology Alliance Program fact sheet](https://www.crowdstrike.com/en-us/partners/technology-partners/) | 2025-07-24 | Ten steps. Partner Portal access is granted **after** the application is conditionally approved and a compliance check passes. Technical accreditation is self-enrolled in CrowdStrike University *through the Partner Portal*. An NFR license and/or API keys are issued **after** accreditation and the technical onboarding call. Marketplace publication happens **after** the certification meeting with the assigned Solution Architect. Three partner levels: Associate, Focus, Elite. |
| [CrowdStrike Partner Program Terms](https://www.crowdstrike.com/en-us/partners/) | undated, read 2026-12-14 | §6.2.3: the partner "shall not make the Partner Integration available to Customers or other third parties until after review and written approval by CrowdStrike." §6.3.1: a production API licence for a Technology Alliance Partner is granted only with CrowdStrike's written approval of the integration. |
| [Falcon SDKs](https://developer.crowdstrike.com/) | read 2026-12-14 | Six official SDKs (Python FalconPy, PowerShell PSFalcon, Go, TypeScript, Rust, Ruby). "Every SDK authenticates the same way: provide your API Client ID and Secret." Install: `pip install crowdstrike-falconpy`. |
| [FalconPy — Hosts](https://docs.falconpy.io/) | read 2026-12-14 | `GET /devices/combined/devices/v1` (`query_devices_by_filter_combined`), scope **hosts: read**. |
| [FalconPy — IOC](https://docs.falconpy.io/) | read 2026-12-14 | `GET /iocs/queries/indicators/v1` (`indicator_search`), scope **ioc-management: read**. |
| [FalconPy — Detects](https://docs.falconpy.io/) | read 2026-12-14 | `GET /detects/queries/detects/v1` (`query_detects`) and `POST /detects/entities/summaries/GET/v1` (`get_detect_summaries`), scope **Detections: READ**. |
| [8 LOLBins Every Threat Hunter Should Know](https://www.crowdstrike.com/en-us/blog/8-lolbins-every-threat-hunter-should-know/) | 2023-03-07 | Falcon OverWatch Elite names Certutil (with Rundll32, Regsvr32, Msiexec, Mshta, MSBuild, WMIC, WmiPrvSe) as one of the eight most commonly abused LOLBins over a year of intrusion data, and publishes hunting guidance per binary. |
| CrowdStrike Marketplace build/publish walkthrough (third party: Metron Labs) | 2026-01-05 | Describes the Foundry App Manager flow and the listing document: an **Actions Documentation** section (action name, description, inputs, outputs, use cases) and a **Configuration Instructions** section (credentials, tokens, environment settings, troubleshooting), plus an exported app package. This is *not* CrowdStrike's own document; treat it as a summary. |

### What a partner cannot do without a Partner Portal account and a tenant's credentials

This is the honest boundary, and the integration is built to sit inside it:

1. **No API call at all.** Every Falcon API needs a Client ID and Secret minted in a customer's
   Falcon console with the right scopes. There is no anonymous or public endpoint to test against.
2. **No NFR tenant.** A development licence is issued by CrowdStrike after technical accreditation
   and the onboarding call. Without it there is nothing to run a query against.
3. **No Partner Portal.** Accreditation, the Partner Program Guide, the Solution Architect
   relationship and the integration verification meeting all live behind it.
4. **No Foundry / Marketplace.** Building a Foundry app and exporting a package for the Marketplace
   requires the portal and the certification step.
5. **No listing.** Per §6.2.3 and §6.3.1, a listing or customer availability before written approval
   is a licence breach, not a shortcut.
6. **No scope elevation.** A key with `hosts:read` cannot query IOCs; the bridge reports the API's
   403 instead of pretending it looked.

---

## 2. What was built

The design is deliberately narrow. ThumbGate decides; CrowdStrike only supplies context. The gate
fires exactly as before. The receipt for that blocked action gains one optional block.

### Files

| File | Lines | What it is |
| --- | --- | --- |
| `src/integrations/crowdstrike/falcon-context.js` | 1–430 | The module: indicator extraction, FQL quoting, query plan, endpoint adapters, client factory, evidence builder. |
| ├ indicator extraction | 53–137 | `extractIndicators()` — sha256, md5, IPv4, hostname, domain, command line, from the blocked action only. Capped at 8. |
| ├ FQL quoting | 140–169 | `fqlQuote()`, `planQueries()` — one indicator to one query per endpoint, with quote/backslash escaping. |
| ├ endpoint adapters | 171–225 | `registerAdapter()` — how one endpoint's answer is read. `iocs`, `detects`, `hosts` registered. A new Falcon endpoint plugs in here. |
| ├ availability | 230–292 | `falconpyAvailable()`, `credentialsPresent()`, `createFalconClient()` — probes Python/FalconPy once, returns `{ available: false, reason }` rather than throwing. |
| ├ evidence | 299–412 | `buildReceiptEvidence()`, `attachEvidence()` — the block that lands on the receipt. |
| `src/integrations/crowdstrike/falconpy-bridge.py` | 1–175 | Optional Python bridge. One JSON request on stdin, one JSON object on stdout. Read operations only; `operation_not_read_only` for anything else. |
| `src/integrations/crowdstrike/policy-pack.js` | 1–178 | Validates a declarative vendor policy pack and compiles it into gate objects. |
| `src/integrations/crowdstrike/index.js` | 1–20 | Single entry point re-exporting both. |
| `config/policy-packs/falcon-lolbin-controls.json` | 1–28 | The worked example: a CrowdStrike-published control as a gate rule. |
| `docs/patches/0001-receipt-evidence.patch` | 1–26 | **The receipt hook, as a patch, not applied in this branch**: 9 added lines to `scripts/action-receipts.js` that carry `params.evidence` into the hashed entry. Nothing changes for a receipt recorded without evidence. See §2.1. |
| `tests/crowdstrike-falcon-context.test.js` | 1–270 | 13 tests. |
| `tests/fixtures/crowdstrike/*.json` | 4 files | Recorded response shapes: no credentials, API error, clean, malicious. |

### The evidence block

```json
{
  "module": "crowdstrike-falcon-context",
  "version": "1.0.0",
  "status": "checked",
  "reason": null,
  "checkedAt": "2026-12-14T21:00:00.000Z",
  "session": "fixture",
  "indicators": [{ "type": "sha256", "value": "e3b0…" }],
  "queries": [
    { "endpoint": "iocs", "operation": "query_iocs", "filter": "type:'sha256',value:'e3b0…'",
      "indicator": "e3b0…", "indicatorType": "sha256", "ok": true, "resultCount": 0, "matched": false }
  ],
  "verdict": "clean",
  "durationMs": 3
}
```

- `status` is `checked` (every query answered), `partial` (some answered, some failed), `error`
  (every query failed), or `not_checked` (nothing was asked: flag off, no credentials, no SDK, no
  indicators).
- `verdict` is `malicious`, `suspicious`, `clean`, `unknown` or `not_checked`. A failed query can
  never yield `clean`. A managed host is reported as `severity: "context"` and does not move the
  verdict on its own.
- Once the receipt hook (§2.1) is applied, the block sits **inside** the receipt's canonical hash
  (`receiptEntryHash`, `scripts/action-receipts.js` line 452), so adding or editing it afterwards
  breaks `thumbgate receipts verify`. The test proves that property against the real verifier.

### Turning it on

```bash
export THUMBGATE_CROWDSTRIKE_CONTEXT=1
export FALCON_CLIENT_ID=...        # customer's own key, read scopes only
export FALCON_CLIENT_SECRET=...
# optional: FALCON_BASE_URL for a non-US-1 cloud, THUMBGATE_CROWDSTRIKE_TIMEOUT_MS
```

Unset, nothing runs and no receipt field changes. The caller uses `attachEvidence()` at the one
place a blocked action is recorded:

```js
const { attachEvidence } = require('./integrations/crowdstrike');
recordReceipt(await attachEvidence({ toolName, toolInput, target, decision: 'deny', ruleId }));
```

Required Falcon scopes: `hosts:read`, `ioc-management:read` (or `iocs:read`), `detections:read`.
No write scope is requested, and the bridge refuses any operation outside the three queries.

### 2.1 The receipt hook, and why it ships as a patch

One function has to change for the block to land in the chain: `normalizeReceipt()` in
`scripts/action-receipts.js` builds the object that gets hashed, and it currently drops any key it
does not name. The change is additive and inert unless a caller passes `evidence`:

```bash
git apply docs/patches/0001-receipt-evidence.patch
```

```diff
@@ -222,6 +222,14 @@
   const policy = (params.policy && typeof params.policy === 'object') ? params.policy : currentPolicyVersion();
+
+  const evidence = (params.evidence && typeof params.evidence === 'object' && !Array.isArray(params.evidence))
+    ? params.evidence
+    : null;
@@ -238,6 +246,7 @@
     ruleId,
     policy,
+    ...(evidence ? { evidence } : {}),
   };
```

It is a patch rather than a commit here because `scripts/action-receipts.js` is 68 KB and the
change was not written blind against a file that could not be read whole in this session. The
patch is the same 9 added lines, the context lines were checked line-for-line against `main`, and
the test proves the property that matters (evidence in an entry is covered by the chain and cannot
be edited afterwards). A one-commit follow-up applies it: `git apply`, then
`node --test tests/receipt-chain.test.js tests/crowdstrike-falcon-context.test.js`.

### Why FalconPy stays optional

ThumbGate is Node; FalconPy is Python. Rather than shipping a half-port of their SDK, the Node
module shells out to `falconpy-bridge.py`, which imports the customer's own installed FalconPy.
If Python or FalconPy is missing, `createFalconClient()` returns `sdk_unavailable` and the receipt
says so. There is no vendored copy, no pinned version and no network call from the test suite.

---

## 3. Policy direction: a vendor control as data, not code

A partner's published recommendation should not need a ThumbGate release. It needs a JSON file.

### Format

```json
{
  "schemaVersion": 1,
  "packId": "vendor-controls",
  "vendor": "Vendor",
  "version": "1.0.0",
  "title": "…",
  "sources": [{ "id": "doc", "url": "https://…", "date": "YYYY-MM-DD", "title": "…" }],
  "rules": [{
    "id": "kebab-case-rule",
    "match": { "pattern": "<JavaScript regex source>", "description": "…" },
    "action": "block" | "warn",
    "severity": "low" | "medium" | "high",
    "message": "what the developer sees",
    "source": "doc"
  }]
}
```

Validation (`policy-pack.js:94–126`): schema version, kebab-case ids, https source URLs with
`YYYY-MM-DD` dates, a rule may only `block` or `warn` (never contain, never write), the pattern must
compile and must not nest quantifiers, and every rule must cite a declared source.

Compilation (`policy-pack.js:128–152`) emits the gate shape the engine already loads, plus
provenance:

```json
{
  "id": "pack:crowdstrike-falcon-lolbin-controls:certutil-ingress-transfer",
  "pattern": "\\bcertutil(?:\\.exe)?\\b[^\\n]*(?:-urlcache|-verifyctl|-split\\b|https?://)",
  "action": "block",
  "message": "certutil used to download or split a file is the LOLBin pattern …",
  "severity": "high",
  "policyPack": { "packId": "crowdstrike-falcon-lolbin-controls", "vendor": "CrowdStrike", "version": "1.0.0" },
  "evidence": { "url": "https://www.crowdstrike.com/en-us/blog/8-lolbins-every-threat-hunter-should-know/", "date": "2023-03-07", "sourceId": "cs-lolbins-2023" }
}
```

### The worked example

`config/policy-packs/falcon-lolbin-controls.json` turns CrowdStrike's 2023-03-07 OverWatch LOLBin
research into one gate: `certutil` invoked with `-urlcache`, `-verifyctl`, `-split` or a URL on the
command line is blocked, with a message that says what to do instead. Certificate work
(`certutil -dump cert.pem`) is deliberately not matched — the citation is about ingress tool
transfer, so the rule is narrowed to that use, not to the binary.

That is the whole point of the format: a vendor statement becomes a reviewable data diff with its
citation attached, and the gate stays as narrow as the statement.

---

## 4. What a partner account would add

Concretely, and in the order the partnership grants it:

1. **A test tenant.** API keys against an NFR Falcon tenant, so the three query paths are exercised
   against real responses instead of recorded shapes.
2. **Scope matrix confirmation.** Which scopes a Marketplace-listed app may request, and whether
   `ioc-management:read` is granted to partners or only `iocs:read`.
3. **The Integration Concept Document review.** Business value, joint customers, support commitments.
4. **Foundry and the listing.** App ID, workflow sharing settings, exported package, the listing
   document, the Marketplace review.
5. **Certification.** A Solution Architect session that approves the integration and the listing
   language, which is also what §6.3.1 requires before production use by joint customers.
6. **GTM.** Marketplace Manager, joint content.

None of that changes the code written here; it changes what can be tested and published.

---

## 5. Questions to put to their team

Send these to the Business Development Manager / Solution Architect, not as a support ticket:

1. For a Technology Alliance integration that only **reads** (hosts, IOC, detections), which scopes
   should the app request, and is `ioc-management:read` available to partners or should we use
   `iocs:read`?
2. Does an integration that enriches a third-party audit receipt with Falcon context need to be a
   Foundry app, a Marketplace listing, or can it stay an out-of-band API client the customer runs?
3. For that read-only pattern, is per-customer API key issuance acceptable, or does CrowdStrike
   require OAuth app registration per tenant?
4. What does the certification meeting expect for a read-only integration — a demo tenant, an
   architecture diagram, a support runbook, or all three?
5. Which Marketplace categories and listing fields apply to a security-orchestration integration
   with no UI of its own?
6. What are the rate limits and fair-use expectations for `/devices/combined/devices/v1` and
   `/iocs/queries/indicators/v1` when called per blocked action rather than in bulk?
7. Is "CrowdStrike" usable in the listing title and description under the Partner Program Terms,
   and what trademark wording is approved?
8. For the Concept Document, what counts as a joint customer reference at Associate level?

---

## 6. Marketplace listing draft (public requirements only)

The public material is enough to write the two sections the listing needs, and not enough to fill
the commercial fields. Written in their format, marked where only the portal can answer.

### App name

ThumbGate for CrowdStrike Falcon

### Short description (one line)

Read-only Falcon context on every AI-agent command that ThumbGate blocks.

### Actions documentation

| Action | Description | Inputs | Outputs | Use case |
| --- | --- | --- | --- | --- |
| `enrich_blocked_action` | On a blocked agent command, look up its indicators in the customer's Falcon tenant and attach what came back to the signed audit receipt. | `toolName`, `toolInput` (command line), `target`, `decision`, `ruleId` | `evidence` block: indicators, per-endpoint query filters, result counts, verdict, timestamp | An auditor asks why an agent was stopped and whether the indicator was already known-bad; the answer is in the receipt, not in a second console. |
| `compile_policy_pack` | Turn a vendor-published control (JSON with a citation) into a gate rule, without a code change. | pack JSON | gate objects with `id`, `pattern`, `action`, provenance | Adopt a vendor's published LOLBin guidance as an enforced rule the same day, with the citation on the rule. |

### Configuration instructions

1. In the Falcon console, create an API client with **read-only** scopes: `hosts:read`,
   `ioc-management:read` (or `iocs:read`), `detections:read`. Nothing else is used.
2. Set `FALCON_CLIENT_ID` and `FALCON_CLIENT_SECRET` in the environment of the machine running
   ThumbGate. For a non-US-1 cloud set `FALCON_BASE_URL`.
3. `pip install crowdstrike-falconpy` on that machine (optional; without it the integration reports
   `sdk_unavailable` and changes nothing).
4. Set `THUMBGATE_CROWDSTRIKE_CONTEXT=1`.
5. Verify: run a blocked command, then `thumbgate receipts verify` — the receipt carries an
   `evidence` block with `status`, `queries`, `verdict`.
6. Troubleshooting: `no_credentials` (variables unset), `sdk_unavailable` (FalconPy not importable by
   `python3`), `api_error: access denied` (scope missing on the API client), `partial_error` (one
   endpoint failed; the receipt says `unknown`, never `clean`).

### Fields only the portal defines

Pricing tier, commercial model, support SLAs and hours, category placement, screenshots and video,
install type (Foundry app vs. API client), and the approved trademark wording. These are not public,
so they are left blank rather than invented.

---

## 7. Verification

### Tests actually run

`node --test tests/crowdstrike-falcon-context.test.js`, run locally on Node v24.14.0 with the real
`scripts/action-receipts.js` and the four recorded fixtures. Result:

```
ℹ tests 13
ℹ pass 13
ℹ fail 0
ℹ duration_ms 108
```

| Test | Asserts |
| --- | --- |
| off by default: no flag, no Falcon call, and the receipt says why | `status: not_checked`, `reason: disabled`, zero client calls |
| no credentials: fails closed to not_checked, never to a verdict | `reason: no_credentials`, `verdict: not_checked`, indicators still recorded |
| a clean answer from Falcon marks the receipt clean, with the filter it used | `checked`/`clean`, filter `type:'sha256'`, every answered query empty |
| a malicious IOC and detection mark the receipt malicious at high severity | `malicious`, IOC severity `high`, host reported as `context` only |
| a Falcon API error is recorded as an error, never as clean | `error`/`unknown`, API message kept |
| a host match alone still cannot make an unverifiable answer look clean | `partial`, verdict not `clean` |
| a missing FalconPy is reported as sdk_unavailable, not hidden | client unavailable, reason `sdk_unavailable` |
| missing credentials win over a missing SDK | reason `no_credentials` |
| indicators come from the blocked command, and FQL values are escaped | sha256/IPv4/domain/cmdline extraction, escaped quotes in every filter |
| nothing but the three read operations can reach Falcon | allowlist is exactly the three queries, all `:read` |
| evidence inside a receipt entry is covered by the hash chain | the real verifier accepts an entry carrying evidence, `entry_edited` after tampering, and a receipt without evidence keeps its previous shape |
| a CrowdStrike-published control compiles into a gate with its citation attached | gate id, `block`, citation URL/date, matches download flags, not `-dump` |
| a policy pack without a citation, with a write action or with a bad pattern is refused | `unknown_source`, `bad_action`, `pattern_invalid`, `pattern_redos`, `bad_source_url` |

The bridge was also exercised directly:

```
$ echo '{"op":"query_hosts","params":{"filter":"hostname:'"'"'x'"'"'"}}' | python3 falconpy-bridge.py
{"ok": false, "error": "falconpy_unavailable"}
$ echo '{"op":"contain_host","params":{"filter":"x"}}' | python3 falconpy-bridge.py
{"ok": false, "error": "operation_not_read_only: contain_host"}
```

### Not verified

Stated plainly, because each one needs something this session does not have:

1. **No live Falcon API call.** FalconPy is not installed here and there is no tenant or API key.
   Every query path is exercised through recorded fixtures and the bridge's own refusal paths.
2. **Exact FalconPy entity-step method names.** `query_devices_by_filter_combined`,
   `indicator_search` and `query_detects` are taken from the public docs. The follow-on entity calls
   (`get_indicator`, `get_detect_summaries`) are resolved by name at runtime with documented
   fallbacks; if an installed FalconPy lacks them the bridge answers `sdk_method_missing: <name>`
   rather than failing silently. This needs one run against a tenant to confirm.
3. **The repo's full test suite and CI.** Only the new test file was run here, against the real
   `action-receipts.js` plus a local stand-in for `scripts/feedback-paths.js` (the sandbox has no
   checkout). The GitHub checks will run the real suite on the PR.
4. **The receipt hook is not applied in this branch.** It is `docs/patches/0001-receipt-evidence.patch`
   (§2.1). Until it is applied, `attachEvidence()` produces the block but `recordReceipt()` drops it.
5. **The gate engine's extra-gate file loader.** The compiled gate uses the `id`/`pattern`/`action`
   shape the engine already reads (`tests/receipt-chain.test.js` shows the same shape), but this
   session could not read `scripts/gates-engine.js` to confirm how an extra gate file is included.
   Wiring a pack is therefore documented, not asserted.
6. **Marketplace acceptance.** No listing was submitted; it cannot be, without a partner portal
   account and certification (§6.2.3, §6.3.1).
7. **Any claim of CrowdStrike review or approval.** None has happened. This is a partner-side draft.
