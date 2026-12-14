# ADR: Memory and Self-Improvement Layer

- **Status:** Proposed
- **Date:** 2026-12-13
- **Decision scope:** Four additive capabilities for ThumbGate; no replacement of existing policy, command-gating, or model-client behavior.

## Context and constraints

ThumbGate is an open-source, local-first policy and observability layer. It evaluates a proposed tool call in an agent pre-action hook and can allow, warn, or deny it. It remembers thumbs-down feedback so a repeat of the mistake can be flagged before it runs. These capabilities do not make ThumbGate a sandbox, firewall, or containment boundary: it does not block every call, and its effective enforcement depends on the agent integration and call type.

The current enforcement and advisory boundaries are part of this decision, not something the memory layer changes:

| Integration | Existing behavior |
| --- | --- |
| claude-code, codex, gemini, forge | Hard pre-tool-use enforcement |
| cursor | Hard for shell only; advisory for file edits and MCP; its shell hook fails open on error |
| cline, opencode | Advisory |
| amp | Feedback capture only |

ThumbGate already has `scripts/llm-client.js`, which supports Anthropic, a configurable OpenAI-compatible gateway (`THUMBGATE_LLM_GATEWAY_URL`, `THUMBGATE_LLM_GATEWAY_MODEL`, `THUMBGATE_LLM_GATEWAY_TOKEN`), Z.ai, and Gemini. Learned rules already exist and warn by default. Deterministic command gating already exists. This ADR adds safeguards and capabilities around those existing pieces; it does not replace them, silently elevate their authority, or claim identical enforcement across integrations.

The design remains local-first: memory and replay data belong to the local ThumbGate installation unless a user explicitly chooses otherwise. All learned behavior must have inspectable provenance. Learned rules remain warn-only unless and until the replay gate passes and the integration can apply the resulting verdict; replay must never silently auto-promote a rule to deny.

## 1. Scoped memory

**Decision.** Keep two disjoint namespaces: project memory keyed by repository identity and user memory keyed by the local user's stable ThumbGate identity. A lookup must name its scope; project lookups cannot fall through into another project's namespace. User memory is intentionally distinct from project facts. Store append-only fact history and use supersession links rather than destructive updates.

**Entry shape:**

```json
{
  "id": "memory-entry-id",
  "scope": { "type": "project", "repo_id": "stable-repository-identity" },
  "key": "preferred-test-command",
  "value": "npm test -- --runInBand",
  "source": { "kind": "session", "id": "session-id" },
  "created_at": "RFC-3339 timestamp",
  "superseded_by": null,
  "confidence": 1.0
}
```

`scope.type` is exactly `project` or `user`; a user-scoped entry identifies the local user rather than a repository. `source` identifies the originating session or file (and its identifier/path). `confidence` is an explicit numeric value in the inclusive range 0–1, not a license to infer or silently write facts. A correction or explicit user statement creates a new entry; if it replaces an existing fact, the new entry points back through history by setting the older entry's `superseded_by` to the new ID. History is retained.

**Write policy.** Write only when the user explicitly corrects ThumbGate or explicitly states a fact to remember. Do not derive persistent facts from behavior, tool output, model guesses, or repeated observations without an explicit statement. Preserve the source and scope of every write.

**Read policy.** Inject only a bounded, relevant index (with a configured entry/token limit) into context, never the full store. By default return only current, non-superseded entries from the requested namespace. Do not expose one project's entries to another project. Provide a way for a caller to request history explicitly when needed.

**Acceptance criterion.** Seed two project namespaces with conflicting values for the same key. A lookup in either project returns only its own value. Supersede one value and verify the default lookup does not return the superseded entry, while history still retains it.

## 2. Replay gate before trusting a learned rule

**Decision.** A thumbs-down may create a candidate learned rule, but a candidate remains warn-only until replay demonstrates both that it prevents the exact triggering case and that it does not regress a protected corpus of previously passing cases. Replay uses the same deterministic evaluation path and relevant integration policy as the candidate rule; store the corpus and result so the decision is auditable.

**Gate shape:**

```json
{
  "rule_id": "rule-id",
  "trigger_case_id": "case-id-that-produced-thumbs-down",
  "protected_corpus": { "version": "corpus-version", "case_ids": ["passing-case-id"] },
  "thresholds": { "require_trigger_fixed": true, "max_regressions": 0 },
  "result": {
    "status": "passed",
    "trigger_fixed": true,
    "regressions": 0,
    "evaluated_cases": 12,
    "evaluated_at": "RFC-3339 timestamp"
  }
}
```

Thresholds are configurable. Defaults are mandatory success on the triggering case and zero verdict regressions across the protected set. “Trigger fixed” means replay of the exact case that produced the thumbs-down now receives the intended protective outcome. A regression is a changed verdict on a protected previously-passing case. If replay fails, cannot run, lacks the trigger case, or cannot evaluate the protected set, the candidate stays advisory/warn-only; it is never auto-promoted to deny. Passing replay makes a rule eligible for the existing policy path only—agent-specific enforcement limits continue to apply.

**Acceptance criterion.** A candidate that fixes its trigger but changes the verdict of even one protected passing case fails replay and remains warn-only.

## 3. Versioned rules with rollback

**Decision.** Every rule is versioned, including learned rules. A rule version records the correction that produced it and, when applicable, the replay result that promoted it. Updating a rule creates a new version; it does not overwrite the prior version. Provide a single rollback operation (for example, `thumbgate rules rollback <rule-id>`) that restores the immediately preceding version as active and records the rollback in history. Rollback changes ThumbGate's rule selection only; it does not modify agent integration capabilities.

**Rule-version shape:**

```json
{
  "rule_id": "rule-id",
  "version": 2,
  "rule": { "condition": "normalized rule condition", "verdict": "warn" },
  "correction": { "source": "session-id", "text": "explicit correction that produced this rule" },
  "replay_result": { "status": "passed", "result_id": "replay-result-id" },
  "created_at": "RFC-3339 timestamp",
  "rollback_of": null
}
```

For versions not yet replay-promoted, `replay_result` is null and the rule remains warn-only. A rollback is represented as a new history event/version pointing to the version being restored; old versions remain inspectable.

**Acceptance criterion.** Promote a candidate version and record its verdict on the triggering command; perform one rollback command; reevaluate that command and verify the prior version and its prior verdict are restored.

## 4. Failure detection and recovery for the hook

**Decision.** Instrument the hook boundary to detect a hook error, a configured timeout, or a configurable number `N` of consecutive evaluations with no progress. Define progress as completion of an evaluation with a recorded verdict or an explicit terminal error; repeated hung/unfinished evaluations count as no progress. On detection, stop trusting the failed evaluation, use the documented fallback behavior for that specific agent and call type, emit an observable failure event, and surface it through the configured local diagnostic channel. Never silently swallow a hook failure or crash the agent session merely to report it.

Fallback is integration-specific: follow the actual documented adapter behavior rather than assuming a universal fail-open or fail-closed policy. In particular, state plainly that Cursor's shell hook fails open on error. The other integrations' existing enforcement/advisory/capture boundaries above remain in force; this ADR does not invent a new fallback guarantee for them. Failure handling does not turn ThumbGate into a sandbox, firewall, or guarantee that every call is blocked.

**Failure-event shape:**

```json
{
  "event": "hook_failure",
  "agent": "cursor",
  "call_type": "shell",
  "failure": { "kind": "exception", "message": "sanitized error", "consecutive_no_progress": 0 },
  "fallback": "documented adapter behavior: fail-open",
  "occurred_at": "RFC-3339 timestamp",
  "surfaced": true
}
```

Failure kinds include `exception`, `timeout`, and `no_progress`. Do not include secrets in error messages or events.

**Acceptance criterion.** Force a hook exception for a named agent; verify a failure event is logged with that agent name, the applicable fallback is used, the failure is surfaced, and the agent session does not crash.

## What we deliberately did not do

We did not copy any other project's code or wording. We did not add embeddings or a vector store; those are deferred until the simple scoped store is proven insufficient. We did not replace the existing model clients, deterministic command gating, or learned-rule behavior. We did not claim ThumbGate blocks every call or is a sandbox, firewall, or containment boundary, and we did not broaden any integration's enforcement scope.

## Phased plan

1. **Phase 1 — scoped memory + versioned rules.** Implement the two namespaces, explicit-only writes, bounded current-fact reads, supersession history, rule versions, provenance, and one-command rollback. Add their acceptance tests.
2. **Phase 2 — replay gate.** Add configurable trigger/protected-corpus replay thresholds with defaults of trigger fixed and zero regressions. Keep missing/failed replay warn-only. Add the regression rejection acceptance test.
3. **Phase 3 — failure detection.** Add exception, timeout, and no-progress detection; per-integration fallback reporting; observable surfaced events; and the forced-exception acceptance test.
